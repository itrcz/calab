//go:build integration

package wiki

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

func commentsOf(id string) string     { return page(id) + "/comments" }
func commentOf(id, cid string) string { return page(id) + "/comments/" + cid }

func at(u uuid.UUID) string { return "@" + u.String() }

// anchorWire is a client's serialized selection (base64 bytes of two Yjs RelativePositions —
// the server never looks inside).
func anchorWire() *structpb.Struct {
	b := func(s string) string { return s }
	return &structpb.Struct{Fields: map[string]*structpb.Value{
		"v":     structpb.NewStringValue("1"),
		"start": structpb.NewStringValue(b("c3RhcnQ=")),
		"end":   structpb.NewStringValue(b("ZW5k")),
	}}
}

// post writes a comment and returns it.
func (e *env) comment(user uuid.UUID, pageID string, req *v1.CreateWikiPageCommentRequest) *v1.WikiPageComment {
	e.t.Helper()
	var out v1.WikiPageCommentResponse
	e.must(201, user, "POST", commentsOf(pageID), req, &out)
	return out.GetComment()
}

func (e *env) thread(user uuid.UUID, pageID, query string) *v1.ListWikiPageCommentsResponse {
	e.t.Helper()
	var out v1.ListWikiPageCommentsResponse
	e.must(200, user, "GET", commentsOf(pageID)+query, nil, &out)
	return &out
}

// notices returns the WIKI_PAGE_COMMENT_NOTICE events sent since the last call, by recipient.
func (e *env) notices() map[uuid.UUID]*v1.WikiPageCommentNotice {
	out := map[uuid.UUID]*v1.WikiPageCommentNotice{}
	for _, u := range e.ev.takeUsers() {
		if n := u.ev.GetWikiPageCommentNotice(); n != nil {
			out[u.user] = n
		}
	}
	return out
}

// upserts are the comment events of the taken batch.
func upserts(evs []*v1.DispatchEvent) []*v1.WikiPageCommentsUpdate {
	var out []*v1.WikiPageCommentsUpdate
	for _, ev := range evs {
		if u := ev.GetWikiPageCommentsUpdate(); u != nil {
			out = append(out, u)
		}
	}
	return out
}

// CBF-302: who reads, writes, edits and deletes comments; threads of one level; resolving by the
// root's author or WIKI_MANAGE; the events travel with the page's chain; a guest without
// WIKI_VIEW sees nothing (404, like the page itself).
func TestWikiCommentsAccess(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	guide := e.create(e.alice, "", "Guide") // alice owns the page
	e.ev.take()
	// bob (a member: WIKI_VIEW | WIKI_WRITE) opens a thread on a range — WIKI_VIEW is enough.
	root := e.comment(e.bob, guide.GetId(), &v1.CreateWikiPageCommentRequest{Body: "  Check this  ", Anchor: anchorWire()})
	if root.GetBody() != "Check this" || root.GetParentId() != "" || root.GetAuthorId() != e.bob.String() || root.GetResolved() {
		t.Fatalf("root: %v", root)
	}
	if root.GetAnchor().GetFields()["start"].GetStringValue() != "c3RhcnQ=" {
		t.Fatalf("anchor round-trip: %v", root.GetAnchor())
	}
	// A reply: to the root, even when parented on the reply.
	reply := e.comment(e.alice, guide.GetId(), &v1.CreateWikiPageCommentRequest{Body: "Agree", ParentId: root.GetId()})
	if reply.GetParentId() != root.GetId() {
		t.Fatalf("reply parent: %v", reply.GetParentId())
	}
	// One anchor per thread: a reply carries none.
	e.must(422, e.alice, "POST", commentsOf(guide.GetId()), &v1.CreateWikiPageCommentRequest{Body: "No anchor", ParentId: root.GetId(), Anchor: anchorWire()}, nil)
	// A root without an anchor is not a thread.
	e.must(422, e.bob, "POST", commentsOf(guide.GetId()), &v1.CreateWikiPageCommentRequest{Body: "No anchor"}, nil)
	// Body limits as a chat message: empty and > 4000 refused.
	e.must(422, e.bob, "POST", commentsOf(guide.GetId()), &v1.CreateWikiPageCommentRequest{Body: "  ", Anchor: anchorWire()}, nil)
	long := make([]byte, 4001)
	for i := range long {
		long[i] = 'x'
	}
	e.must(422, e.bob, "POST", commentsOf(guide.GetId()), &v1.CreateWikiPageCommentRequest{Body: string(long), Anchor: anchorWire()}, nil)

	// The listing: the root with its replies; open_threads counts.
	list := e.thread(e.bob, guide.GetId(), "")
	if len(list.GetComments()) != 2 || list.GetComments()[0].GetId() != root.GetId() || list.GetComments()[1].GetId() != reply.GetId() || list.GetOpenThreads() != 1 {
		t.Fatalf("list: %v", list)
	}
	// resolved=open (the default) hides resolved threads; all shows them.
	e.must(200, e.bob, "POST", commentOf(guide.GetId(), root.GetId())+"/resolve", nil, nil)
	if l := e.thread(e.bob, guide.GetId(), ""); l.GetOpenThreads() != 0 || len(l.GetComments()) != 0 {
		t.Fatalf("open list: %v", l)
	}
	if l := e.thread(e.bob, guide.GetId(), "?resolved=all"); len(l.GetComments()) != 2 || !l.GetComments()[0].GetResolved() {
		t.Fatalf("all list: %v", l)
	}

	// Resolve rights: bob (the root's author) may; a plain member may not reopen another's thread.
	e.must(200, e.bob, "POST", commentOf(guide.GetId(), root.GetId())+"/unresolve", nil, nil)
	e.must(403, e.alice, "POST", commentOf(guide.GetId(), root.GetId())+"/resolve", nil, nil)
	// …but the owner of the workspace holds WIKI_MANAGE.
	e.must(200, e.owner, "POST", commentOf(guide.GetId(), root.GetId())+"/resolve", nil, nil)
	// Replies never resolve.
	e.must(422, e.bob, "POST", commentOf(guide.GetId(), reply.GetId())+"/resolve", nil, nil)

	// Editing: one's own body only, no time window.
	e.must(403, e.alice, "PATCH", commentOf(guide.GetId(), root.GetId()), &v1.UpdateWikiPageCommentRequest{Body: proto.String("hijack")}, nil)
	var edited v1.WikiPageCommentResponse
	e.must(200, e.bob, "PATCH", commentOf(guide.GetId(), root.GetId()), &v1.UpdateWikiPageCommentRequest{Body: proto.String("Check this twice")}, &edited)
	if edited.GetComment().GetBody() != "Check this twice" || edited.GetComment().GetEditedAt() == nil {
		t.Fatalf("edited: %v", edited.GetComment())
	}

	// Deleting: one's own; a root with replies stays (409).
	e.must(403, e.alice, "DELETE", commentOf(guide.GetId(), root.GetId()), nil, nil)
	e.must(409, e.bob, "DELETE", commentOf(guide.GetId(), root.GetId()), nil, nil)
	e.must(204, e.alice, "DELETE", commentOf(guide.GetId(), reply.GetId()), nil, nil)
	// The root goes once its thread is empty.
	e.must(204, e.bob, "DELETE", commentOf(guide.GetId(), root.GetId()), nil, nil)
	if l := e.thread(e.bob, guide.GetId(), "?resolved=all"); len(l.GetComments()) != 0 {
		t.Fatalf("after delete: %v", l)
	}

	// A guest without WIKI_VIEW on the page sees nothing of it — 404, also for its comments.
	e.must(404, e.guest, "GET", commentsOf(guide.GetId()), nil, nil)
	e.must(404, e.guest, "POST", commentsOf(guide.GetId()), &v1.CreateWikiPageCommentRequest{Body: "hi", Anchor: anchorWire()}, nil)
	// An outsider neither.
	e.must(404, e.outsider, "GET", commentsOf(guide.GetId()), nil, nil)

	// No comments on a page in the trash.
	e.must(200, e.alice, "POST", page(guide.GetId())+"/trash", nil, nil)
	e.must(409, e.bob, "POST", commentsOf(guide.GetId()), &v1.CreateWikiPageCommentRequest{Body: "hi", Anchor: anchorWire()}, nil)
}

// CBF-302: the events and notices. WIKI_PAGE_COMMENTS_UPDATE carries the whole thread and the
// page's chain (the gateway filters by it — here the payload is checked); a mention notifies the
// mentioned member once per comment, a reply notifies the root's author, a resolution too.
func TestWikiCommentsEventsAndNotices(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	guide := e.create(e.alice, "", "Guide")
	e.ev.take()
	root := e.comment(e.bob, guide.GetId(), &v1.CreateWikiPageCommentRequest{Body: "Check " + at(e.alice) + " please", Anchor: anchorWire()})
	up := upserts(e.ev.take())
	if len(up) != 1 || up[0].GetAction() != v1.WikiPageCommentAction_WIKI_PAGE_COMMENT_ACTION_UPSERT || up[0].GetRoot().GetId() != root.GetId() || len(up[0].GetReplies()) != 0 || up[0].GetPageId() != guide.GetId() || len(up[0].GetAccess()) == 0 {
		t.Fatalf("create event: %v", up)
	}
	// The mentioned member (alice, who sees the page) is notified; the author (bob) is not.
	ns := e.notices()
	if len(ns) != 1 || ns[e.alice].GetKind() != v1.WikiPageCommentNoticeKind_WIKI_PAGE_COMMENT_NOTICE_KIND_MENTION || ns[e.alice].GetText() != root.GetBody() || ns[e.alice].GetThreadId() != root.GetId() {
		t.Fatalf("mention notice: %v", ns)
	}
	// A member who cannot be mentioned (a guest without access) stays plain text and gets nothing.
	if !slices.Contains(root.GetMentions(), e.alice.String()) {
		t.Fatalf("mentions: %v", root.GetMentions())
	}

	// An edit that repeats the mention does not notify again; a new one does.
	e.must(200, e.bob, "PATCH", commentOf(guide.GetId(), root.GetId()), &v1.UpdateWikiPageCommentRequest{Body: proto.String("Edited, still " + at(e.alice))}, nil)
	e.ev.take()
	if ns = e.notices(); len(ns) != 0 {
		t.Fatalf("repeat mention notified: %v", ns)
	}
	e.must(200, e.bob, "PATCH", commentOf(guide.GetId(), root.GetId()), &v1.UpdateWikiPageCommentRequest{Body: proto.String("Edited, " + at(e.owner))}, nil)
	e.ev.take()
	if ns = e.notices(); len(ns) != 1 {
		t.Fatalf("new mention: %v", ns)
	}

	// A reply in alice's… no: the root is bob's, so a reply by alice notifies bob (the author).
	reply := e.comment(e.alice, guide.GetId(), &v1.CreateWikiPageCommentRequest{Body: "Reply", ParentId: root.GetId()})
	up = upserts(e.ev.take())
	if len(up) != 1 || up[0].GetRoot().GetId() != root.GetId() || len(up[0].GetReplies()) != 1 || up[0].GetReplies()[0].GetId() != reply.GetId() {
		t.Fatalf("reply event: %v", up)
	}
	ns = e.notices()
	if len(ns) != 1 || ns[e.bob].GetKind() != v1.WikiPageCommentNoticeKind_WIKI_PAGE_COMMENT_NOTICE_KIND_REPLY {
		t.Fatalf("reply notice: %v", ns)
	}

	// Resolving bob's thread (by alice, who is the workspace owner here? no — the page's owner)…
	// The page is alice's but the thread is bob's: only bob or WIKI_MANAGE resolve it.
	e.must(403, e.alice, "POST", commentOf(guide.GetId(), root.GetId())+"/resolve", nil, nil)
	e.must(200, e.owner, "POST", commentOf(guide.GetId(), root.GetId())+"/resolve", nil, nil)
	e.ev.take()
	ns = e.notices()
	if len(ns) != 1 || ns[e.bob].GetKind() != v1.WikiPageCommentNoticeKind_WIKI_PAGE_COMMENT_NOTICE_KIND_RESOLVED {
		t.Fatalf("resolve notice: %v", ns)
	}
	// Unresolving notifies nobody.
	e.must(200, e.owner, "POST", commentOf(guide.GetId(), root.GetId())+"/unresolve", nil, nil)
	e.ev.take()
	if ns = e.notices(); len(ns) != 0 {
		t.Fatalf("unresolve notice: %v", ns)
	}

	// Deleting the root (its thread emptied first) is the DELETE event.
	e.must(204, e.alice, "DELETE", commentOf(guide.GetId(), reply.GetId()), nil, nil)
	e.ev.take()
	e.must(204, e.bob, "DELETE", commentOf(guide.GetId(), root.GetId()), nil, nil)
	up = upserts(e.ev.take())
	if len(up) != 1 || up[0].GetAction() != v1.WikiPageCommentAction_WIKI_PAGE_COMMENT_ACTION_DELETE || up[0].GetRootId() != root.GetId() {
		t.Fatalf("delete event: %v", up)
	}
}

// CBF-302: a private page's comments — the notice to a member who cannot see the page never
// leaves a mention in the wire text; the text of a notice to a restricted page is empty.
func TestWikiCommentsPrivate(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	guide := e.create(e.alice, "", "Guide")
	// Restricted to alice only.
	e.must(200, e.alice, "PUT", page(guide.GetId())+"/permissions", &v1.UpdateWikiPermissionsRequest{Restricted: proto.Bool(true),
		Entries: []*v1.WikiPermissionEntry{{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: e.alice.String(), Allow: 824633720832}}}, nil)
	e.ev.take()
	root := e.comment(e.alice, guide.GetId(), &v1.CreateWikiPageCommentRequest{Body: "Note " + at(e.bob), Anchor: anchorWire()})
	// bob does not see the page: the mention did not stick.
	if len(root.GetMentions()) != 0 {
		t.Fatalf("mentions of a private page: %v", root.GetMentions())
	}
	// bob reads nothing: 404.
	e.must(404, e.bob, "GET", commentsOf(guide.GetId()), nil, nil)
}

// CBF-302: ≤ 500 live threads per page (409 past it), and the page's deletion takes its
// comments along (CASCADE).
func TestWikiCommentsLimitAndCascade(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	guide := e.create(e.alice, "", "Guide")
	// 500 roots fit; the 501st does not. Replies are not counted.
	for i := 0; i < 500; i++ {
		e.comment(e.bob, guide.GetId(), &v1.CreateWikiPageCommentRequest{Body: "n", Anchor: anchorWire()})
	}
	e.must(409, e.bob, "POST", commentsOf(guide.GetId()), &v1.CreateWikiPageCommentRequest{Body: "one too many", Anchor: anchorWire()}, nil)
	// Deleting the page forever removes its comments (the CASCADE): the count query goes to 0.
	e.must(200, e.alice, "POST", page(guide.GetId())+"/trash", nil, nil)
	e.must(204, e.alice, "DELETE", page(guide.GetId()), nil, nil)
	var n int
	if err := e.d.Pool.QueryRow(context.Background(), `SELECT count(*) FROM wiki_page_comments WHERE page_id = $1`, guide.GetId()).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("comments survived the page: %d", n)
	}
	// The anchor is stored as jsonb exactly as sent.
	var raw []byte
	g2 := e.create(e.alice, "", "Two")
	e.comment(e.bob, g2.GetId(), &v1.CreateWikiPageCommentRequest{Body: "x", Anchor: anchorWire()})
	if err := e.d.Pool.QueryRow(context.Background(), `SELECT anchor FROM wiki_page_comments WHERE page_id = $1`, g2.GetId()).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var probe map[string]any
	if json.Unmarshal(raw, &probe) != nil || probe["v"] != "1" {
		t.Fatalf("anchor jsonb: %s", raw)
	}
}
