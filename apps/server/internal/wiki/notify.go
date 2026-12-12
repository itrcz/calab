package wiki

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/notifications"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/wikiacl"
)

// Change notices (CBF-303): a page's subscribers learn about its edits once the page has stayed
// quiet for SilenceWindow after the last update frame or snapshot — one notice for a whole
// editing session, never one per keystroke. The sweep (RunNotifySweep, like the trash one) scans
// wiki_pages for live pages with updates past their notified_seq watermark whose edited_at is
// older than the window, notifies the subscribers that still see the page (their «Вики» level,
// notifications.WikiNotifies) except everyone who edited in the window, and closes the watermark.
// Deleting a page forever notifies its subscribers right away (deleteTree → finish) — the page
// row goes, so the sweep never sees its window again.

// SilenceWindow is how long a page must stay quiet before its subscribers are notified.
const SilenceWindow = 10 * time.Minute

// NotifySweepInterval is how often RunNotifySweep looks for closed windows.
const NotifySweepInterval = time.Minute

// notifyBatch bounds one sweep pass (pages per scan).
const notifyBatch = 100

// NoticeRetention is how long the log keeps a notice (like the task notices, ADR-0141).
const NoticeRetention = 90 * 24 * time.Hour

// noticePageMax bounds one history page (GET /api/me/wiki-notices).
const noticePageMax = 100

// wikiFacts builds the decision facts from a GetWikiLevel row.
func wikiFacts(l sqlc.GetWikiLevelRow, kind notifications.WikiKind, subscribed bool) notifications.WikiFacts {
	return notifications.WikiFacts{Kind: kind, Level: notifications.LevelFromDB(l.WikiLevel, v1.NotificationLevel_NOTIFICATION_LEVEL_ALL),
		Subscribed: subscribed, Muted: l.Muted}
}

// noticeEntry is the wire entry of a notice the server is about to deliver.
func noticeEntry(id uuid.UUID, ws, page uuid.UUID, title string, kind notifications.WikiKind, actor *uuid.UUID, at time.Time) *v1.WikiNoticeEntry {
	return &v1.WikiNoticeEntry{Id: id.String(), WorkspaceId: ws.String(), PageId: page.String(), PageTitle: title,
		Kind: kind.Notice(), ActorId: idp(actor), CreatedAt: timestamppb.New(at)}
}

// logWikiNotices writes the notices of one page event into the history (in q's transaction), one
// per user; returns the entries for the live delivery after the commit. Nothing when users is
// empty.
func logWikiNotices(ctx context.Context, q *sqlc.Queries, ws, page uuid.UUID, title string, kind notifications.WikiKind, actor *uuid.UUID, users []uuid.UUID, at time.Time) ([]*v1.WikiNoticeEntry, error) {
	if len(users) == 0 {
		return nil, nil
	}
	pars := sqlc.InsertWikiNoticesParams{WorkspaceID: ws, PageID: page, PageTitle: title}
	out := make([]*v1.WikiNoticeEntry, len(users))
	for i, u := range users {
		id, err := uuid.NewV7()
		if err != nil {
			return nil, err
		}
		pars.Ids = append(pars.Ids, id)
		pars.UserIds = append(pars.UserIds, u)
		pars.Kinds = append(pars.Kinds, int16(kind.Notice())) //nolint:gosec // enum, < 10
		pars.ActorIds = append(pars.ActorIds, actorOrNil(actor))
		out[i] = noticeEntry(id, ws, page, title, kind, actor, at)
	}
	if err := q.InsertWikiNotices(ctx, pars); err != nil {
		return nil, err
	}
	return out, nil
}

func actorOrNil(a *uuid.UUID) uuid.UUID {
	if a == nil {
		return uuid.Nil
	}
	return *a
}

// sendWikiNotices delivers written notices live: WIKI_PAGE_NOTICE to each recipient's own
// channel, like a task notice.
func (s *Service) sendWikiNotices(ctx context.Context, es []*v1.WikiNoticeEntry, users []uuid.UUID) {
	for i, e := range es {
		s.ev.User(ctx, users[i], &v1.DispatchEvent{Event: &v1.DispatchEvent_WikiPageNotice{WikiPageNotice: &v1.WikiPageNotice{Entry: e}}})
	}
}

// noticeOf writes and sends the notices of a page event that just committed outside the sweep
// (a subscription address, a deletion): one small transaction, best effort like the boards'
// notice log. mark (optional) sets the unread mark on the recipients' subscription rows.
func (s *Service) noticeOf(ctx context.Context, ws, page uuid.UUID, title string, kind notifications.WikiKind, actor *uuid.UUID, users []uuid.UUID, mark func(q *sqlc.Queries) error) {
	if len(users) == 0 {
		return
	}
	at := s.Now()
	var es []*v1.WikiNoticeEntry
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		var err error
		if es, err = logWikiNotices(ctx, q, ws, page, title, kind, actor, users, at); err != nil {
			return err
		}
		if mark != nil {
			return mark(q)
		}
		return nil
	})
	if err != nil {
		slog.WarnContext(ctx, "wiki: notice log", "page", page, "err", err)
		return
	}
	s.sendWikiNotices(ctx, es, users)
}

// NotifySweep notifies the subscribers of every page whose edit window closed and prunes the
// history; returns how many users were notified.
func (s *Service) NotifySweep(ctx context.Context) (int, error) {
	now := s.Now()
	pages, err := s.db.Q.ListWikiNotifyDue(ctx, sqlc.ListWikiNotifyDueParams{Before: now.Add(-SilenceWindow), Lim: notifyBatch})
	if err != nil {
		return 0, err
	}
	total := 0
	for _, p := range pages {
		n, err := s.notifyClosed(ctx, p, now)
		if err != nil {
			return total, err
		}
		total += n
	}
	if err := s.pruneNotices(ctx, now); err != nil {
		slog.WarnContext(ctx, "wiki: notice prune", "err", err)
	}
	return total, nil
}

// notifyClosed closes one page's window in a transaction: the page row is locked and re-checked
// (a newer edit reopened the window, a trash hid the page), the recipients are decided, the
// notices written and the watermark advanced. Returns how many users were notified.
func (s *Service) notifyClosed(ctx context.Context, p sqlc.WikiPage, now time.Time) (int, error) {
	cutoff := now.Add(-SilenceWindow)
	var es []*v1.WikiNoticeEntry
	var users []uuid.UUID
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		es, users = nil, nil
		row, err := q.GetWikiPageForUpdate(ctx, p.ID)
		if db.IsNotFound(err) {
			return nil // deleted forever meanwhile
		}
		if err != nil {
			return err
		}
		if row.TrashedAt != nil || row.NotifiedSeq >= row.NextSeq-1 || !row.EditedAt.Before(cutoff) {
			return nil // the window reopened (or the page left the live tree): a later pass
		}
		// Who edited in the window: the update rows, or the page's updated_by once a snapshot
		// compacted them away.
		authors := map[uuid.UUID]bool{}
		ids, err := q.WikiUpdateAuthorsSince(ctx, sqlc.WikiUpdateAuthorsSinceParams{PageID: row.ID, Seq: row.NotifiedSeq})
		if err != nil {
			return err
		}
		for _, a := range ids {
			if a != nil {
				authors[*a] = true
			}
		}
		actor := row.UpdatedBy
		last, err := q.LastWikiUpdateAuthor(ctx, sqlc.LastWikiUpdateAuthorParams{PageID: row.ID, Seq: row.NotifiedSeq})
		switch {
		case err == nil && last != nil:
			actor = last
		case err != nil && !db.IsNotFound(err):
			return err
		}
		subs, err := q.ListWikiSubscribers(ctx, row.ID)
		if err != nil {
			return err
		}
		if len(subs) == 0 {
			return q.CloseWikiNotifyWindow(ctx, row.ID) // nothing to decide: just close
		}
		uids := make([]uuid.UUID, len(subs))
		for i, x := range subs {
			uids[i] = x.UserID
		}
		levels, err := q.GetWikiLevel(ctx, sqlc.GetWikiLevelParams{UserIds: uids, WorkspaceID: row.WorkspaceID})
		if err != nil {
			return err
		}
		ch, err := wikiacl.Load(ctx, q, []uuid.UUID{row.ID})
		if err != nil {
			return err
		}
		res := perm.NewResolver(q)
		for _, l := range levels {
			if authors[l.UserID] {
				continue // they edited the page themselves in this window
			}
			if !notifications.WikiNotifies(wikiFacts(l, notifications.WikiChanged, true)) {
				continue
			}
			// The notice names the page: only who still sees it.
			m, err := res.Member(ctx, row.WorkspaceID, l.UserID)
			if errors.Is(err, perm.ErrNotMember) {
				continue
			}
			if err != nil {
				return err
			}
			if !ch.Bits(m, &row.ID).Has(perm.WikiView) {
				continue
			}
			users = append(users, l.UserID)
		}
		if es, err = logWikiNotices(ctx, q, row.WorkspaceID, row.ID, row.Title, notifications.WikiChanged, actor, users, now); err != nil {
			return err
		}
		if len(users) > 0 {
			if err := q.SetWikiSubscriberNotified(ctx, sqlc.SetWikiSubscriberNotifiedParams{PageID: row.ID, UserIds: users}); err != nil {
				return err
			}
		}
		return q.CloseWikiNotifyWindow(ctx, row.ID)
	})
	if err != nil {
		return 0, err
	}
	s.sendWikiNotices(ctx, es, users)
	return len(users), nil
}

// RunNotifySweep runs NotifySweep every interval until ctx is done.
func (s *Service) RunNotifySweep(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if n, err := s.NotifySweep(ctx); err != nil {
				slog.ErrorContext(ctx, "wiki notify sweep", "err", err)
			} else if n > 0 {
				slog.InfoContext(ctx, "wiki change notices", "users", n)
			}
		}
	}
}

// pruneNotices drops the history past its retention, in bounded batches (guarded, like the
// task notices' prune).
func (s *Service) pruneNotices(ctx context.Context, now time.Time) error {
	before := now.Add(-NoticeRetention)
	for {
		n, err := db.GuardValue(ctx, s.db, func(guarded *sqlc.Queries) (int64, error) {
			return guarded.PruneWikiNoticeLog(ctx, before)
		})
		if err != nil {
			return err
		}
		if n < 5000 {
			return nil
		}
	}
}

// ---- REST ----

// parseNoticePage reads before / limit of GET /api/me/wiki-notices.
func parseNoticePage(r *http.Request) (*uuid.UUID, int32, error) {
	limit := 30
	if s := r.URL.Query().Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > noticePageMax {
			return nil, 0, httpx.BadRequest("limit must be 1..100")
		}
		limit = n
	}
	var before *uuid.UUID
	if s := r.URL.Query().Get("before"); s != "" {
		id, err := uuid.Parse(s)
		if err != nil {
			return nil, 0, httpx.BadRequest("before must be a notice id")
		}
		before = &id
	}
	return before, int32(limit), nil //nolint:gosec // bounded above
}

// listWikiNotices: GET /api/me/wiki-notices?before=&limit=&unread=1 — the caller's wiki notice
// history, newest first (like the task notices, ADR-0141): the entries of pages the caller still
// sees, with their current titles, plus the DELETED ones (the page is gone; the title the notice
// wrote stays).
func (s *Service) listWikiNotices(w http.ResponseWriter, r *http.Request) error {
	before, limit, err := parseNoticePage(r)
	if err != nil {
		return err
	}
	unreadOnly := false
	switch r.URL.Query().Get("unread") {
	case "", "0", "false":
	case "1", "true":
		unreadOnly = true
	default:
		return httpx.BadRequest("unread must be 1 or 0")
	}
	ctx := r.Context()
	me := auth.MustFromContext(ctx).UserID
	rows, err := s.db.Q.ListWikiNoticeLog(ctx, sqlc.ListWikiNoticeLogParams{UserID: me, Before: before, UnreadOnly: unreadOnly, Lim: limit + 1})
	if err != nil {
		return err
	}
	out := &v1.ListWikiNoticesResponse{Entries: []*v1.WikiNoticeEntry{}, HasMore: len(rows) > int(limit)}
	if out.HasMore {
		rows = rows[:limit]
		// The cursor is the last scanned row, not the last listed one (like the task notices).
		out.NextBefore = rows[len(rows)-1].WikiNoticeLog.ID.String()
	}
	if len(rows) == 0 {
		httpx.Write(w, http.StatusOK, out)
		return nil
	}
	// Which of the pages the caller still sees (their titles are current then).
	deleted := notifications.WikiDeleted.Notice()
	ids := make([]uuid.UUID, 0, len(rows))
	seen := map[uuid.UUID]bool{}
	for _, l := range rows {
		if v1.WikiNoticeKind(l.WikiNoticeLog.Kind) != deleted && !seen[l.WikiNoticeLog.PageID] {
			seen[l.WikiNoticeLog.PageID] = true
			ids = append(ids, l.WikiNoticeLog.PageID)
		}
	}
	titles := map[uuid.UUID]string{}
	if len(ids) > 0 {
		pages, err := s.db.Q.ListWikiPagesByIDs(ctx, ids)
		if err != nil {
			return err
		}
		ch, err := wikiacl.Load(ctx, s.db.Q, ids)
		if err != nil {
			return err
		}
		members := map[uuid.UUID]perm.Member{} // per workspace
		for _, pg := range pages {
			m, ok := members[pg.WorkspaceID]
			if !ok {
				m, err = perm.FromContext(ctx).Member(ctx, pg.WorkspaceID, me)
				if err != nil {
					return err
				}
				members[pg.WorkspaceID] = m
			}
			if ch.Bits(m, &pg.ID).Has(perm.WikiView) {
				titles[pg.ID] = pg.Title
			}
		}
	}
	for _, l := range rows {
		kind, _ := notifications.WikiKindOf(v1.WikiNoticeKind(l.WikiNoticeLog.Kind)) // the log stores wire numbers
		e := noticeEntry(l.WikiNoticeLog.ID, l.WikiNoticeLog.WorkspaceID, l.WikiNoticeLog.PageID, l.WikiNoticeLog.PageTitle,
			kind, l.WikiNoticeLog.ActorID, l.WikiNoticeLog.CreatedAt)
		if t, ok := titles[l.WikiNoticeLog.PageID]; ok {
			e.PageTitle = t // the current title of a page that still exists
		}
		e.Unread = l.Unread
		out.Entries = append(out.Entries, e)
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// seenPage: PUT /api/wiki/pages/{id}/read — the caller opened the page: its notices become read
// (the same unread rule as the tasks', ADR-0176).
func (s *Service) seenPage(w http.ResponseWriter, r *http.Request) error {
	a, err := s.pathPage(r)
	if err != nil {
		return err
	}
	me := auth.MustFromContext(r.Context()).UserID
	if err := db.GuardExec(r.Context(), s.db, func(guarded *sqlc.Queries) error {
		return guarded.SeenWikiPage(r.Context(), sqlc.SeenWikiPageParams{PageID: a.page.ID, UserID: me})
	}); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
