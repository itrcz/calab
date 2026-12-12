package wiki

import (
	"context"
	"errors"
	"net/http"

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

// Subscriptions (CBF-303): a subscriber of a page reads its change notices in the inbox, like a
// task watcher (ADR-0076). Any member with WIKI_VIEW subscribes themselves; subscribing someone
// else needs the same WIKI_VIEW and the target to see the page too (checked on the page's chain).
// Unsubscribing is one's own or the owner's / WIKI_MANAGE's. The creator of a page is subscribed
// by the create path; the migration backfilled the existing authors.

// MaxSubscribers bounds the subscribers of one page (like the task watchers, ADR-0076).
const MaxSubscribers = 50

func subscriberProto(row sqlc.WikiPageSubscriber) *v1.WikiSubscriber {
	return &v1.WikiSubscriber{UserId: row.UserID.String(), AddedBy: idp(row.AddedBy), CreatedAt: timestamppb.New(row.CreatedAt)}
}

// targetSees reports whether member uid sees page id through chain loaded with q (their own bits,
// not the caller's); false for a non-member.
func targetSees(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, chain *wikiacl.Chains, id, uid uuid.UUID) (bool, error) {
	m, err := perm.NewResolver(q).Member(ctx, ws, uid)
	if errors.Is(err, perm.ErrNotMember) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return chain.Bits(m, &id).Has(perm.WikiView), nil
}

// listSubscribers: GET /api/wiki/pages/{id}/subscribers (WIKI_VIEW on the page) — the
// subscribers, oldest first.
func (s *Service) listSubscribers(w http.ResponseWriter, r *http.Request) error {
	a, err := s.pathPage(r)
	if err != nil {
		return err
	}
	rows, err := s.db.Q.ListWikiSubscribers(r.Context(), a.page.ID)
	if err != nil {
		return err
	}
	out := &v1.WikiSubscribersResponse{Subscribers: []*v1.WikiSubscriber{}}
	for _, row := range rows {
		out.Subscribers = append(out.Subscribers, subscriberProto(row))
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// addSubscriber: PUT /api/wiki/pages/{id}/subscribers/{uid} — oneself with WIKI_VIEW on the page;
// someone else with WIKI_VIEW there too, but only a member who also sees the page (the target
// gets a «вас подписали» notice). Beyond MaxSubscribers: 409.
func (s *Service) addSubscriber(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id", "page")
	if err != nil {
		return err
	}
	uid, err := httpx.PathUUID(r, "uid", "user")
	if err != nil {
		return err
	}
	me := auth.MustFromContext(r.Context()).UserID
	ctx := r.Context()
	var page sqlc.WikiPageHead
	var chain []perm.TreeNode
	var addressed []uuid.UUID
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		a, err := resolve(r, q, id)
		if err != nil {
			return err
		}
		if err := writable(ctx, q, a.page.WorkspaceID); err != nil {
			return err
		}
		// The page row lock orders the cap check with concurrent adds.
		row, err := q.GetWikiPageForUpdate(ctx, a.page.ID)
		if db.IsNotFound(err) {
			return errNoPage
		}
		if err != nil {
			return err
		}
		if row.TrashedAt != nil {
			return errTrashed
		}
		page, chain = row, a.nodes()
		if uid != me {
			ok, err := targetSees(ctx, q, page.WorkspaceID, a.chain, page.ID, uid)
			if err != nil {
				return err
			}
			if !ok {
				return httpx.Conflict("the user does not see this page")
			}
		}
		subs, err := q.ListWikiSubscribers(ctx, page.ID)
		if err != nil {
			return err
		}
		has := false
		for _, x := range subs {
			if x.UserID == uid {
				has = true
				break
			}
		}
		if !has && len(subs) >= MaxSubscribers {
			return httpx.Conflict("at most 50 subscribers")
		}
		if _, err := q.AddWikiSubscriber(ctx, sqlc.AddWikiSubscriberParams{PageID: page.ID, UserID: uid, AddedBy: &me}); err != nil {
			return err
		}
		if uid != me {
			// «Вас подписали» — by the target's own wiki level (CBF-303).
			levels, err := q.GetWikiLevel(ctx, sqlc.GetWikiLevelParams{UserIds: []uuid.UUID{uid}, WorkspaceID: page.WorkspaceID})
			if err != nil {
				return err
			}
			if len(levels) == 1 && notifications.WikiNotifies(wikiFacts(levels[0], notifications.WikiSubscribed, true)) {
				addressed = []uuid.UUID{uid}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	// The unread mark: the notice is unread until the target opens the page or reads the inbox.
	s.noticeOf(ctx, page.WorkspaceID, page.ID, page.Title, notifications.WikiSubscribed, &me, addressed,
		func(q *sqlc.Queries) error {
			return q.SetWikiSubscriberNotified(ctx, sqlc.SetWikiSubscriberNotifiedParams{PageID: page.ID, UserIds: addressed})
		})
	s.publishSubscribers(ctx, page, chain)
	return s.respondSubscribers(w, r, page.ID)
}

// removeSubscriber: DELETE /api/wiki/pages/{id}/subscribers/{uid} — oneself («Отписаться»), or
// someone else for the owner of the page / WIKI_MANAGE.
func (s *Service) removeSubscriber(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id", "page")
	if err != nil {
		return err
	}
	uid, err := httpx.PathUUID(r, "uid", "user")
	if err != nil {
		return err
	}
	me := auth.MustFromContext(r.Context()).UserID
	ctx := r.Context()
	var page sqlc.WikiPageHead
	var chain []perm.TreeNode
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		a, err := resolve(r, q, id)
		if err != nil {
			return err
		}
		page, chain = a.page, a.nodes()
		if uid != me && !a.structure() {
			return errNotStructure
		}
		n, err := q.RemoveWikiSubscriber(ctx, sqlc.RemoveWikiSubscriberParams{PageID: page.ID, UserID: uid})
		if err != nil {
			return err
		}
		if n == 0 {
			return httpx.NotFound("subscriber")
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.publishSubscribers(ctx, page, chain)
	return s.respondSubscribers(w, r, page.ID)
}

// respondSubscribers answers with the page's subscribers as they are after the change.
func (s *Service) respondSubscribers(w http.ResponseWriter, r *http.Request, id uuid.UUID) error {
	rows, err := s.db.Q.ListWikiSubscribers(r.Context(), id)
	if err != nil {
		return err
	}
	out := &v1.WikiSubscribersResponse{Subscribers: []*v1.WikiSubscriber{}}
	for _, row := range rows {
		out.Subscribers = append(out.Subscribers, subscriberProto(row))
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// publishSubscribers announces a committed change of a page's subscribers: WIKI_PAGE_SUBSCRIBERS_
// UPDATE to the workspace channel, routed by the page's chain.
func (s *Service) publishSubscribers(ctx context.Context, p sqlc.WikiPageHead, chain []perm.TreeNode) {
	subs, err := s.db.Q.ListWikiSubscriberIDs(ctx, []uuid.UUID{p.ID})
	if err != nil {
		return
	}
	ids := make([]string, 0, len(subs))
	for _, row := range subs {
		if row.PageID == p.ID {
			ids = append(ids, row.UserID.String())
		}
	}
	s.publish(ctx, p.WorkspaceID, []*v1.DispatchEvent{{Event: &v1.DispatchEvent_WikiPageSubscribersUpdate{WikiPageSubscribersUpdate: &v1.WikiPageSubscribersUpdate{
		WorkspaceId: p.WorkspaceID.String(), PageId: p.ID.String(), SubscriberIds: ids, Access: wikiacl.Levels(chain),
	}}}})
}
