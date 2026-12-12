// Package botowner implements ADR-0190 (CBF-267): a bot never stays the sole access basis of an
// object. Where a bot would be recorded as the creator or owner of a board, room, wiki page or
// disk item, the bot's author is recorded instead (Recorder); whatever a bot still owns when it
// is deleted is handed over to the author — or, failing that, to the workspace owner — in the
// same transaction (HandOver). The one-time migration of existing rows is
// 00191_bot_content_ownership.sql; the boundaries per entity are the ADR's table.
package botowner

import (
	"bytes"
	"context"
	"errors"
	"slices"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/diskacl"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/wikiacl"
	"github.com/calaba/calaba/server/internal/wsaudit"
)

// Recorder returns the user to record as the creator of an object that bot creates in workspace
// ws: the bot's author (bots.owner_user_id) when they are a member of ws, not a guest, with the
// create bit; otherwise the workspace owner (ADR-0190 §3). A caller that turns out not to be a
// live bot (no bots row) is returned unchanged with redirected false — record them as before.
func Recorder(ctx context.Context, q *sqlc.Queries, ws, bot uuid.UUID, createBit perm.Bits) (uuid.UUID, bool, error) {
	row, err := q.GetBotOwnerRow(ctx, bot)
	if db.IsNotFound(err) {
		return bot, false, nil
	}
	if err != nil {
		return uuid.Nil, false, err
	}
	bit := int64(createBit) //nolint:gosec // a workspace bit
	ok, err := q.MemberWithCreateBit(ctx, sqlc.MemberWithCreateBitParams{WorkspaceID: ws, UserID: row.OwnerUserID, Bit: bit})
	if err != nil {
		return uuid.Nil, false, err
	}
	if ok {
		return row.OwnerUserID, true, nil
	}
	owner, err := q.GetWorkspaceOwnerID(ctx, ws)
	if err != nil {
		return uuid.Nil, false, err
	}
	return owner, true, nil
}

// HandOver moves everything the bot still owns — boards, persistent rooms, wiki pages and disk
// items, in every workspace where it has any — to its author, or to the workspace owner when
// there is no suitable author (ADR-0190 §4), and drops the bot's personal overrides in the
// board, wiki, disk and canvas permission tables (rooms are cleaned by the caller's usual
// account removal). Boards and rooms go to the author as a plain member: they are the bot's own
// top-level objects, exactly the scenario of the card. A wiki page or a disk item goes to the
// author only when they already see it through their own bits — handing a node of a closed
// folder to someone who does not see the folder would leak it; then it goes to the workspace
// owner instead. Private boards and rooms, and nodes in restricted sections, are recorded in the
// workspace journal as take-overs by actor (the manager deleting the bot). author may be nil
// (the bots row is gone — leftovers of a bot deleted earlier): everything goes to workspace
// owners. Per-object gateway events are not published: BOT_DELETE and the member removal that
// follow make the clients drop the stale state.
func HandOver(ctx context.Context, q *sqlc.Queries, bot uuid.UUID, author *uuid.UUID, actor uuid.UUID) error {
	owned := &bot
	boards, err := q.BoardsCreatedBy(ctx, owned)
	if err != nil {
		return err
	}
	rooms, err := q.PersistentRoomsCreatedBy(ctx, owned)
	if err != nil {
		return err
	}
	pages, err := q.WikiPagesOwnedBy(ctx, owned)
	if err != nil {
		return err
	}
	items, err := q.DiskItemsOwnedBy(ctx, owned)
	if err != nil {
		return err
	}

	// Boards: the author as a plain member, else the workspace owner; the recipient manages the
	// board like the creator (BoardOnly, what the board take-over grants), private ones journaled.
	for _, b := range boards {
		to, err := plainRecipient(ctx, q, b.WorkspaceID, author)
		if err != nil {
			return err
		}
		if _, err := q.SetBoardCreator(ctx, sqlc.SetBoardCreatorParams{ID: b.ID, CreatedBy: &to}); err != nil {
			return err
		}
		if err := q.GrantBoardUserOverride(ctx, sqlc.GrantBoardUserOverrideParams{
			BoardID: b.ID, UserID: to.String(), Allow: int64(perm.BoardOnly), //nolint:gosec // bit mask
		}); err != nil {
			return err
		}
		if b.IsPrivate || b.Restricted {
			if err := wsaudit.RecordTakeOver(ctx, q, b.WorkspaceID, actor, wsaudit.SubjectBoard, b.ID, &bot); err != nil {
				return err
			}
		}
	}

	// Persistent rooms: the same recipient; a private room also gets every room bit personally
	// (RoomOnly, what the room take-over grants) and is journaled. A public room's creator carries
	// no rights — the new creator is bookkeeping only.
	for _, rm := range rooms {
		if rm.WorkspaceID == nil { // a room outside every workspace (a DM's shadow): no owner to fall back to
			continue
		}
		to, err := plainRecipient(ctx, q, *rm.WorkspaceID, author)
		if err != nil {
			return err
		}
		if _, err := q.SetRoomCreator(ctx, sqlc.SetRoomCreatorParams{ID: rm.ID, CreatedBy: &to}); err != nil {
			return err
		}
		if rm.IsPrivate || rm.Restricted {
			if err := q.GrantUserOverride(ctx, sqlc.GrantUserOverrideParams{
				RoomID: rm.ID, UserID: to.String(), Allow: int64(perm.RoomOnly), //nolint:gosec // bit mask
			}); err != nil {
				return err
			}
			if err := wsaudit.RecordTakeOver(ctx, q, *rm.WorkspaceID, actor, wsaudit.SubjectRoom, rm.ID, &bot); err != nil {
				return err
			}
		}
	}

	// Wiki and Disk: per workspace under its tree lock (the structural changes serialize on it),
	// the visibility rule of the doc comment, the section's journal subject.
	for _, g := range byWorkspace(pages, func(p sqlc.WikiPagesOwnedByRow) (uuid.UUID, uuid.UUID) {
		return p.WorkspaceID, p.ID
	}) {
		if err := q.LockWikiTree(ctx, g.ws); err != nil {
			return err
		}
		chains, err := wikiacl.Load(ctx, q, g.ids)
		if err != nil {
			return err
		}
		for _, id := range g.ids {
			to, err := seeingRecipient(ctx, q, g.ws, author, func(m perm.Member) bool {
				return chains.Bits(m, &id).Has(perm.WikiView)
			})
			if err != nil {
				return err
			}
			if err := q.SetWikiPageOwner(ctx, sqlc.SetWikiPageOwnerParams{ID: id, OwnerID: &to}); err != nil {
				return err
			}
			if perm.RestrictedIn(chains.Nodes(id)) {
				if err := wsaudit.RecordTakeOver(ctx, q, g.ws, actor, wsaudit.SubjectWikiPage, id, &bot); err != nil {
					return err
				}
			}
		}
	}
	for _, g := range byWorkspace(items, func(p sqlc.DiskItemsOwnedByRow) (uuid.UUID, uuid.UUID) {
		return p.WorkspaceID, p.ID
	}) {
		if err := q.LockDiskTree(ctx, g.ws); err != nil {
			return err
		}
		chains, err := diskacl.Load(ctx, q, g.ids)
		if err != nil {
			return err
		}
		for _, id := range g.ids {
			to, err := seeingRecipient(ctx, q, g.ws, author, func(m perm.Member) bool {
				return chains.Bits(m, &id).Has(perm.DiskView)
			})
			if err != nil {
				return err
			}
			if _, err := q.SetDiskItemOwner(ctx, sqlc.SetDiskItemOwnerParams{ID: id, OwnerID: &to}); err != nil {
				return err
			}
			if perm.RestrictedIn(chains.Nodes(id)) {
				if err := wsaudit.RecordTakeOver(ctx, q, g.ws, actor, wsaudit.SubjectDiskItem, id, &bot); err != nil {
					return err
				}
			}
		}
	}

	// The dead account's personal rows in the sections the account removal never covered.
	for _, del := range []func(context.Context, string) error{
		q.DeleteBoardUserOverridesEverywhere,
		q.DeleteWikiUserOverridesEverywhere,
		q.DeleteDiskUserOverridesEverywhere,
		q.DeleteCanvasUserOverridesEverywhere,
	} {
		if err := del(ctx, bot.String()); err != nil {
			return err
		}
	}
	return nil
}

// plainRecipient is who receives a board or a room of the bot in workspace ws: the author when
// they are still a member there (not a guest), else the workspace owner.
func plainRecipient(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, author *uuid.UUID) (uuid.UUID, error) {
	if author != nil {
		member, err := q.MemberNotGuest(ctx, sqlc.MemberNotGuestParams{WorkspaceID: ws, UserID: *author})
		if err != nil {
			return uuid.Nil, err
		}
		if member {
			return *author, nil
		}
	}
	return q.GetWorkspaceOwnerID(ctx, ws)
}

// seeingRecipient is plainRecipient for a wiki page or a disk item, where the author must also
// see the node through their own bits (sees) — a node of a closed folder must not leak to the
// author (ADR-0190 §4, the review fix of the first implementation).
func seeingRecipient(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, author *uuid.UUID, sees func(perm.Member) bool) (uuid.UUID, error) {
	if author != nil {
		m, err := perm.NewResolver(q).Member(ctx, ws, *author)
		switch {
		case err == nil:
			if m.Role != perm.RoleGuest && sees(m) {
				return *author, nil
			}
		case errors.Is(err, perm.ErrNotMember):
			// Below: the workspace owner.
		default:
			return uuid.Nil, err
		}
	}
	return q.GetWorkspaceOwnerID(ctx, ws)
}

// byWorkspace groups ids by their workspace and returns the groups with the workspaces sorted
// (the tree locks are taken in one order).
func byWorkspace[T any](rows []T, of func(T) (uuid.UUID, uuid.UUID)) []group {
	index := map[uuid.UUID][]uuid.UUID{}
	for _, r := range rows {
		ws, id := of(r)
		index[ws] = append(index[ws], id)
	}
	out := make([]group, 0, len(index))
	for ws, ids := range index {
		out = append(out, group{ws: ws, ids: ids})
	}
	slices.SortFunc(out, func(a, b group) int { return bytes.Compare(a.ws[:], b.ws[:]) })
	return out
}

type group struct {
	ws  uuid.UUID
	ids []uuid.UUID
}
