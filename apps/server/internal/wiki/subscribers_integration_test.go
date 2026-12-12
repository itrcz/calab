//go:build integration

package wiki

import (
	"context"
	"testing"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// Subscriptions and change notices (CBF-303): the REST routes, the quiet-window sweep, the
// deletion notices and the notice history.

// userRecorder keeps the user-channel events (WIKI_PAGE_NOTICE) per user.
type userRecorder struct {
	recorder
	users map[uuid.UUID][]*v1.DispatchEvent
}

func newUserRecorder() *userRecorder {
	return &userRecorder{users: map[uuid.UUID][]*v1.DispatchEvent{}}
}

func (r *userRecorder) User(_ context.Context, u uuid.UUID, ev *v1.DispatchEvent) {
	r.users[u] = append(r.users[u], ev)
}

// noticesOf reads the user's wiki notice history.
func (e *env) noticesOf(user uuid.UUID, unreadOnly bool) *v1.ListWikiNoticesResponse {
	e.t.Helper()
	q := ""
	if unreadOnly {
		q = "?unread=1"
	}
	var out v1.ListWikiNoticesResponse
	e.must(200, user, "GET", "/api/me/wiki-notices"+q, nil, &out)
	return &out
}

// kindsOf the entries' kinds.
func kindsOf(es []*v1.WikiNoticeEntry) []v1.WikiNoticeKind {
	out := make([]v1.WikiNoticeKind, len(es))
	for i, e := range es {
		out[i] = e.GetKind()
	}
	return out
}

// age makes the page's last edit older than the silence window.
func (e *env) age(pageID string) {
	e.t.Helper()
	if _, err := e.d.Pool.Exec(context.Background(),
		`UPDATE wiki_pages SET edited_at = now() - interval '11 minutes' WHERE id = $1`, pageID); err != nil {
		e.t.Fatal(err)
	}
}

// edit appends one update frame as user (a content edit).
func (e *env) edit(pageID string, user uuid.UUID) {
	e.t.Helper()
	if _, err := e.d.Q.AppendWikiUpdate(context.Background(), sqlc.AppendWikiUpdateParams{
		PageID: uuid.MustParse(pageID), Data: []byte{1, 2, 3}, AuthorID: &user}); err != nil {
		e.t.Fatal(err)
	}
}

// setWikiLevel sets the user's «Вики» level in the workspace (” = the default row-less ALL).
func (e *env) setWikiLevel(user uuid.UUID, level string) {
	e.t.Helper()
	var lp *string
	if level != "" {
		lp = &level
	}
	if _, err := e.d.Pool.Exec(context.Background(),
		`INSERT INTO workspace_notification_settings (user_id, workspace_id, level, task_level, wiki_level)
		 VALUES ($1, $2, 'mentions', 'all', coalesce($3, 'all'))
		 ON CONFLICT (user_id, workspace_id) DO UPDATE SET wiki_level = coalesce($3, 'all')`, user, e.ws, lp); err != nil {
		e.t.Fatal(err)
	}
}

func TestWikiSubscribersRest(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	ctx := context.Background()
	p := e.create(e.alice, "", "Doc")
	id := p.GetId()

	// The creator is the first subscriber.
	var subs v1.WikiSubscribersResponse
	e.must(200, e.alice, "GET", page(id)+"/subscribers", nil, &subs)
	if len(subs.GetSubscribers()) != 1 || subs.GetSubscribers()[0].GetUserId() != e.alice.String() {
		t.Fatalf("creator not subscribed: %v", subs.GetSubscribers())
	}

	// A viewer subscribes themselves; the list and the event follow.
	e.must(200, e.bob, "PUT", page(id)+"/subscribers/"+e.bob.String(), nil, &subs)
	if len(subs.GetSubscribers()) != 2 {
		t.Fatalf("bob not subscribed: %v", subs.GetSubscribers())
	}
	if ev := e.findSubscribersEvent(id); ev == nil || len(ev.GetSubscriberIds()) != 2 {
		t.Fatalf("no subscribers event: %v", ev)
	}

	// A viewer subscribes another member (who sees the page): the target is notified.
	e.ev.take()
	e.must(200, e.alice, "PUT", page(id)+"/subscribers/"+e.owner.String(), nil, &subs)
	if len(subs.GetSubscribers()) != 3 {
		t.Fatalf("owner not subscribed: %v", subs.GetSubscribers())
	}
	his := e.noticesOf(e.owner, false)
	if len(his.GetEntries()) != 1 || his.GetEntries()[0].GetKind() != v1.WikiNoticeKind_WIKI_NOTICE_KIND_SUBSCRIBED ||
		his.GetEntries()[0].GetActorId() != e.alice.String() {
		t.Fatalf("owner not addressed: %v", his.GetEntries())
	}

	// Subscribing someone who does not see the page: 409 (the outsider is no member at all).
	if w := e.call(e.alice, "PUT", page(id)+"/subscribers/"+e.outsider.String(), nil, nil); w.Code != 409 {
		t.Fatalf("outsider subscribe: %d %s", w.Code, w.Body.String())
	}
	// Who does not see the page cannot subscribe themselves or list it: 404, as if no page.
	if w := e.call(e.outsider, "PUT", page(id)+"/subscribers/"+e.outsider.String(), nil, nil); w.Code != 404 {
		t.Fatalf("outsider self subscribe: %d", w.Code)
	}
	if w := e.call(e.outsider, "GET", page(id)+"/subscribers", nil, nil); w.Code != 404 {
		t.Fatalf("outsider list: %d", w.Code)
	}
	// A guest (no WIKI_VIEW) is the same 404.
	if w := e.call(e.guest, "PUT", page(id)+"/subscribers/"+e.guest.String(), nil, nil); w.Code != 404 {
		t.Fatalf("guest self subscribe: %d", w.Code)
	}

	// Unsubscribing someone else is the owner's / WIKI_MANAGE's; one's own is free.
	if w := e.call(e.bob, "DELETE", page(id)+"/subscribers/"+e.owner.String(), nil, nil); w.Code != 403 {
		t.Fatalf("bob removes owner: %d", w.Code)
	}
	e.must(200, e.alice, "DELETE", page(id)+"/subscribers/"+e.owner.String(), nil, &subs) // alice owns the page
	e.must(200, e.bob, "DELETE", page(id)+"/subscribers/"+e.bob.String(), nil, &subs)
	if w := e.call(e.bob, "DELETE", page(id)+"/subscribers/"+e.bob.String(), nil, nil); w.Code != 404 {
		t.Fatalf("not a subscriber: %d", w.Code)
	}

	// The cap: 50 subscribers, the 51st is 409.
	e.must(200, e.alice, "PUT", page(id)+"/subscribers/"+e.bob.String(), nil, &subs)
	for i := 0; i < 48; i++ {
		u := uuid.New()
		if _, err := e.d.Pool.Exec(ctx, `INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)`,
			u, u.String()[:8]+"@cap.test", "Cap"); err != nil {
			t.Fatal(err)
		}
		if _, err := e.d.Q.AddMember(ctx, sqlc.AddMemberParams{WorkspaceID: e.ws, UserID: u, Role: "member"}); err != nil {
			t.Fatal(err)
		}
		if w := e.call(e.alice, "PUT", page(id)+"/subscribers/"+u.String(), nil, nil); w.Code != 200 {
			t.Fatalf("cap %d: %d %s", i, w.Code, w.Body.String())
		}
	}
	if w := e.call(e.alice, "PUT", page(id)+"/subscribers/"+e.owner.String(), nil, nil); w.Code != 409 {
		t.Fatalf("over cap: %d %s", w.Code, w.Body.String())
	}
}

// findSubscribersEvent scans the recorded workspace events for the page's subscribers event.
func (e *env) findSubscribersEvent(pageID string) *v1.WikiPageSubscribersUpdate {
	for _, ev := range e.ev.take() {
		if u := ev.GetWikiPageSubscribersUpdate(); u != nil && u.GetPageId() == pageID {
			return u
		}
	}
	return nil
}

func TestWikiChangeNoticeWindow(t *testing.T) {
	r := newUserRecorder()
	e := newEnv(t, SyncConfig{})
	e.svc.ev = r
	ctx := context.Background()
	p := e.create(e.alice, "", "Doc")
	id := p.GetId()
	// Bob subscribes (the creator alice already is).
	e.must(200, e.bob, "PUT", page(id)+"/subscribers/"+e.bob.String(), nil, nil)

	// Frames while the page is being edited: no notice until the window closes.
	e.edit(id, e.alice)
	e.edit(id, e.alice)
	if n, err := e.svc.NotifySweep(ctx); err != nil || n != 0 {
		t.Fatalf("fresh edits notified: %d %v", n, err)
	}
	if es := e.noticesOf(e.bob, false).GetEntries(); len(es) != 0 {
		t.Fatalf("bob notified early: %v", kindsOf(es))
	}

	// The window closes: one CHANGED notice to bob; alice (the author) gets none.
	e.age(id)
	if n, err := e.svc.NotifySweep(ctx); err != nil || n != 1 {
		t.Fatalf("sweep: %d %v", n, err)
	}
	es := e.noticesOf(e.bob, false).GetEntries()
	if len(es) != 1 || es[0].GetKind() != v1.WikiNoticeKind_WIKI_NOTICE_KIND_CHANGED || es[0].GetPageTitle() != "Doc" {
		t.Fatalf("bob's notice: %v", es)
	}
	if es := e.noticesOf(e.alice, false).GetEntries(); len(es) != 0 {
		t.Fatalf("author notified: %v", kindsOf(es))
	}
	// The live event went to bob's channel only.
	if len(r.users[e.bob]) == 0 || r.users[e.bob][0].GetWikiPageNotice() == nil {
		t.Fatalf("no live notice to bob: %v", r.users[e.bob])
	}

	// The sweep does not repeat a closed window.
	e.age(id)
	if n, err := e.svc.NotifySweep(ctx); err != nil || n != 0 {
		t.Fatalf("repeat: %d %v", n, err)
	}

	// The next editing session (bob edits, alice is the subscriber): one notice to alice.
	e.edit(id, e.bob)
	e.age(id)
	if n, err := e.svc.NotifySweep(ctx); err != nil || n != 1 {
		t.Fatalf("second window: %d %v", n, err)
	}
	es = e.noticesOf(e.alice, false).GetEntries()
	if len(es) != 1 || es[0].GetKind() != v1.WikiNoticeKind_WIKI_NOTICE_KIND_CHANGED {
		t.Fatalf("alice's notice: %v", es)
	}

	// Unread until the page is opened; then read.
	if es := e.noticesOf(e.alice, true).GetEntries(); len(es) != 1 || !es[0].GetUnread() {
		t.Fatalf("not unread: %v", es)
	}
	e.must(204, e.alice, "PUT", page(id)+"/read", nil, nil)
	if es := e.noticesOf(e.alice, true).GetEntries(); len(es) != 0 {
		t.Fatalf("still unread: %v", es)
	}

	// The «Вики» level gates the change notices: bob (NONE) gets nothing, and alice is the
	// author — the sweep closes the window with nobody notified.
	e.setWikiLevel(e.bob, "none")
	e.edit(id, e.alice)
	e.age(id)
	if n, err := e.svc.NotifySweep(ctx); err != nil || n != 0 {
		t.Fatalf("level sweep: %d %v", n, err)
	}
	if got := len(e.noticesOf(e.bob, false).GetEntries()); got != 1 {
		t.Fatalf("bob with NONE notified: %d entries", got)
	}
}

func TestWikiDeletedNotice(t *testing.T) {
	r := newUserRecorder()
	e := newEnv(t, SyncConfig{})
	e.svc.ev = r
	ctx := context.Background()
	p := e.create(e.alice, "", "Doomed")
	id := p.GetId()
	e.must(200, e.bob, "PUT", page(id)+"/subscribers/"+e.bob.String(), nil, nil)
	// A pending window that never fires as CHANGED: the page is deleted first.
	e.edit(id, e.alice)
	e.age(id)

	// To the trash, then forever.
	e.must(200, e.alice, "POST", page(id)+"/trash", nil, nil)
	e.must(204, e.alice, "DELETE", page(id), nil, nil)

	// The sweep has nothing: the page is gone.
	if n, err := e.svc.NotifySweep(ctx); err != nil || n != 0 {
		t.Fatalf("sweep after delete: %d %v", n, err)
	}
	// Bob has exactly one DELETED notice (not CHANGED); alice, the deleter, none.
	es := e.noticesOf(e.bob, false).GetEntries()
	if len(es) != 1 || es[0].GetKind() != v1.WikiNoticeKind_WIKI_NOTICE_KIND_DELETED || es[0].GetPageTitle() != "Doomed" {
		t.Fatalf("bob's deletion notice: %v", es)
	}
	if es := e.noticesOf(e.alice, false).GetEntries(); len(es) != 0 {
		t.Fatalf("deleter notified: %v", kindsOf(es))
	}
	// The subscription rows went with the page (CASCADE).
	if n, err := e.d.Q.CountWikiSubscribers(ctx, uuid.MustParse(id)); err != nil || n != 0 {
		t.Fatalf("subscribers left: %d %v", n, err)
	}
}

func TestWikiNoticeVisibility(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	ctx := context.Background()
	p := e.create(e.alice, "", "Hidden")
	id := p.GetId()
	e.must(200, e.bob, "PUT", page(id)+"/subscribers/"+e.bob.String(), nil, nil)
	e.edit(id, e.alice)
	e.age(id)

	// The page is closed to everyone but its owner alice: the sweep skips bob (no WIKI_VIEW on a
	// restricted page), so the notice never names a page he cannot see.
	if _, err := e.d.Pool.Exec(ctx, `UPDATE wiki_pages SET restricted = true WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if n, err := e.svc.NotifySweep(ctx); err != nil || n != 0 {
		t.Fatalf("restricted sweep: %d %v", n, err)
	}
	if es := e.noticesOf(e.bob, false).GetEntries(); len(es) != 0 {
		t.Fatalf("bob notified about a hidden page: %v", kindsOf(es))
	}
}
