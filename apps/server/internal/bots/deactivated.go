package bots

import (
	"context"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// OwnerDeactivated implements workspaces.OwnedBots (ADR-0197): the owner's access to wsID is
// disabled, so no bot token the person holds may act there any more. The bots they created in
// wsID lose their token (the bot and its history stay; a MANAGE_BOTS member of the workspace
// may reissue a token, which the person no longer sees); their bots added to wsID from another
// workspace leave wsID (they keep working at home, where the person may still work). Runs in
// the caller's transaction; after announces the change.
func (s *Service) OwnerDeactivated(ctx context.Context, q *sqlc.Queries, wsID, owner uuid.UUID) (func(context.Context), error) {
	owned, err := q.ListOwnedBotsInWorkspace(ctx, sqlc.ListOwnedBotsInWorkspaceParams{WorkspaceID: wsID, OwnerID: owner})
	if err != nil {
		return nil, err
	}
	type revoked struct {
		id  uuid.UUID
		old *uuid.UUID
	}
	var (
		rv   []revoked
		gone []uuid.UUID
	)
	for _, b := range owned {
		if b.WorkspaceID == wsID {
			if b.TokenHash == nil {
				continue // no token to revoke
			}
			if _, err := q.RevokeBotToken(ctx, b.UserID); err != nil {
				return nil, err
			}
			rv = append(rv, revoked{id: b.UserID, old: b.TokenID})
			continue
		}
		if _, err := q.RemoveMember(ctx, sqlc.RemoveMemberParams{WorkspaceID: wsID, UserID: b.UserID}); err != nil {
			return nil, err
		}
		if err := q.DeleteUserOverridesInWorkspace(ctx, sqlc.DeleteUserOverridesInWorkspaceParams{WorkspaceID: wsID, UserID: b.UserID.String()}); err != nil {
			return nil, err
		}
		gone = append(gone, b.UserID)
	}
	if len(rv) == 0 && len(gone) == 0 {
		return nil, nil
	}
	return func(ctx context.Context) {
		for _, b := range rv {
			if s.auth != nil {
				s.auth.BotTokenChanged(ctx, b.id, b.old)
			}
			s.announce(ctx, b.id)
		}
		for _, id := range gone {
			s.left(ctx, wsID, id)
		}
		s.hooks.invalidate()
	}, nil
}
