package wiki

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/structpb"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/messages"
	"github.com/calaba/calaba/server/internal/notifications"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/wikiacl"
)

// Inline comments of a wiki page (CBF-302, ADR-0189): a server entity next to the Yjs document,
// like the canvas comments (ADR-0127 wave 4) — a page is not a room, task comments would not fit.
// A thread is a root with the anchor (the selection as the commenting client serialized it: a
// pair of Yjs RelativePositions, opaque jsonb here) and its replies (one level). Every route
// resolves the page first: without WIKI_VIEW on it the answer is 404, for a comment too (its id
// says nothing). Commenting — a root, a reply — editing one's own body and deleting one's own
// comment take WIKI_VIEW (a comment is lighter than an edit: WIKI_WRITE changes the text, a
// comment talks about it); resolving / reopening a thread takes the authorship of its root or
// WIKI_MANAGE. No writes on a page in the trash (409) or in a suspended workspace. Mentions are
// "@<user_id>" in the body (messages.ParseMentions); only members who see the page are kept
// (mentionable), the rest stay plain text, and each kept one gets a WIKI_PAGE_COMMENT_NOTICE once
// per comment. The root's author is noticed of a reply and of a resolution the same way.
//
// Comments are not journaled (wiki_activity stays structural; the text edits live in the
// versions) and not searched (v1).

// Comment limits.
const (
	MaxCommentBody     = 4000 // characters (wiki_page_comments CHECK)
	MaxCommentMentions = 10   // distinct users per comment
	MaxWikiThreads     = 500  // live roots per page
	maxNotified        = 100  // wiki_page_comments.notified CHECK: later mentions are not notified
	commentPage        = 50
	maxCommentPage     = 100
	noticeText         = 200 // characters of the comment in a notice
	maxAnchor          = 2048
)

var (
	errNoComment   = httpx.NotFound("comment")
	errNoAnchor    = httpx.Validation("anchor", "a new thread needs the anchor of its range")
	errNotAuthor   = httpx.Forbidden("only the author may edit or delete their comment")
	errHasReplies  = httpx.Conflict("the thread has replies: delete them first")
	errNotARoot    = httpx.Validation("resolved", "only a thread (its first comment) is resolved")
	errCantResolve = httpx.Forbidden("only the author of the thread or WIKI_MANAGE may resolve it")
	errTooMany     = httpx.Conflict("a page holds at most 500 comment threads")
)

func commentProto(c sqlc.WikiPageComment) *v1.WikiPageComment {
	out := &v1.WikiPageComment{
		Id: c.ID.String(), PageId: c.PageID.String(), AuthorId: idp(c.AuthorID), ParentId: idp(c.ParentID),
		Body: c.Body, Mentions: make([]string, len(c.Mentions)), Resolved: c.ResolvedAt != nil, ResolvedBy: idp(c.ResolvedBy),
		CreatedAt: timestamppb.New(c.CreatedAt), Anchor: jsonStruct(c.Anchor),
	}
	for i, u := range c.Mentions {
		out.Mentions[i] = u.String()
	}
	if c.EditedAt != nil {
		out.EditedAt = timestamppb.New(*c.EditedAt)
	}
	if c.ResolvedAt != nil {
		out.ResolvedAt = timestamppb.New(*c.ResolvedAt)
	}
	return out
}

// commentBody trims and checks a comment's text: 1..4000 characters, no control characters but
// line breaks and tabs (like a chat message).
func commentBody(s string) (string, error) {
	s = strings.TrimSpace(s)
	if n := utf8.RuneCountInString(s); n == 0 || n > MaxCommentBody {
		return "", httpx.Validation("body", "body must be 1..4000 characters")
	}
	if strings.ContainsFunc(s, func(r rune) bool { return (r < 0x20 && r != '\n' && r != '\t') || r == 0x7f }) {
		return "", httpx.Validation("body", "body must not contain control characters")
	}
	return s, nil
}

// bodyMentions are the distinct users a body @mentions (messages.ParseMentions: not in code);
// 422 above MaxCommentMentions. @everyone / @here are plain text in a comment.
func bodyMentions(body string) ([]uuid.UUID, error) {
	ids, _ := messages.ParseMentions(body)
	if len(ids) > MaxCommentMentions {
		return nil, httpx.Validation("body", "a comment mentions at most 10 people")
	}
	return ids, nil
}

// anchorJSON is the wire anchor as stored: a small jsonb object the server never interprets.
func anchorJSON(a *structpb.Struct) ([]byte, error) {
	if a == nil {
		return nil, errNoAnchor
	}
	b, err := protojson.Marshal(a)
	if err != nil || len(b) < 2 {
		return nil, errNoAnchor
	}
	if len(b) > maxAnchor {
		return nil, httpx.Validation("anchor", "the anchor is too large")
	}
	var probe map[string]any
	if json.Unmarshal(b, &probe) != nil || len(probe) == 0 {
		return nil, errNoAnchor
	}
	return b, nil
}

// commentable checks that the caller may comment on a: a live page they see, in a workspace that
// is not suspended (WIKI_VIEW is enough — CBF-302).
func commentable(ctx context.Context, q *sqlc.Queries, a access) error {
	if err := writable(ctx, q, a.page.WorkspaceID); err != nil {
		return err
	}
	if a.page.TrashedAt != nil {
		return errTrashed
	}
	if !a.bits.Has(perm.WikiView) {
		return httpx.Forbidden("WIKI_VIEW required")
	}
	return nil
}

// mentionable keeps the users of ids who see a page with this chain: members of ws (guests too,
// by the page's rules), not bots, not disabled. It reads through q (inside the write's
// transaction), like the canvas's.
func mentionable(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, chain []perm.TreeNode, ids []uuid.UUID) ([]uuid.UUID, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	users, err := q.ListUsersByIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	people := make(map[uuid.UUID]bool, len(users))
	for _, u := range users {
		people[u.ID] = !u.IsBot && u.DisabledAt == nil
	}
	live := make([]uuid.UUID, 0, len(ids))
	for _, u := range ids {
		if people[u] {
			live = append(live, u)
		}
	}
	rows, err := q.ListMembersAccess(ctx, sqlc.ListMembersAccessParams{WorkspaceID: ws, UserIds: live})
	if err != nil {
		return nil, err
	}
	members := make(map[uuid.UUID]sqlc.ListMembersAccessRow, len(rows))
	for _, row := range rows {
		members[row.UserID] = row
	}
	out := make([]uuid.UUID, 0, len(live))
	for _, u := range live {
		row, ok := members[u]
		if !ok {
			continue
		}
		m := perm.NewMember(u.String(), perm.Role(row.Role), perm.RoleList(row.RoleIds, row.RolePositions, row.RolePermissions))
		m.OwnerSeesPrivate = row.OwnerSeesPrivate
		if perm.ComputeWikiPageIn(m, chain).Has(perm.WikiView) {
			out = append(out, u)
		}
	}
	return out, nil
}

// notifiedAfter adds the mentions (but the author) to the comment's notified set and returns the
// set and who is new in it — the ones to notice. Past maxNotified nobody more is.
func notifiedAfter(was, mentions []uuid.UUID, author uuid.UUID) (all, fresh []uuid.UUID) {
	all = slices.Clone(was)
	for _, u := range mentions {
		if u == author || slices.Contains(all, u) || len(all) >= maxNotified {
			continue
		}
		all = append(all, u)
		fresh = append(fresh, u)
	}
	if all == nil {
		all = []uuid.UUID{}
	}
	return all, fresh
}

// takeComment spends the caller's comment budget (nil limiter = unlimited).
func (s *Service) takeComment(ctx context.Context, user uuid.UUID) error {
	if s.CommentLimit == nil {
		return nil
	}
	return s.CommentLimit.Take(ctx, user.String())
}

// listComments: GET /api/wiki/pages/{id}/comments?resolved=all|open&cursor=&limit= — a page of
// threads, the oldest first, each root followed by its replies.
func (s *Service) listComments(w http.ResponseWriter, r *http.Request) error {
	a, err := s.pathPage(r)
	if err != nil {
		return err
	}
	qs := r.URL.Query()
	cur, err := optUUID(qs.Get("cursor"), "cursor")
	if err != nil {
		return err
	}
	limit, err := pageLimit(r, commentPage, maxCommentPage)
	if err != nil {
		return err
	}
	open := qs.Get("resolved") != "all"
	ctx, q := r.Context(), s.db.Q
	roots, err := q.ListWikiThreads(ctx, sqlc.ListWikiThreadsParams{PageID: a.page.ID, Cursor: orNil(cur), OpenOnly: open, Lim: int32(limit + 1)}) //nolint:gosec // ≤ 101
	if err != nil {
		return err
	}
	out := &v1.ListWikiPageCommentsResponse{}
	if len(roots) > limit {
		roots = roots[:limit]
		out.NextCursor = roots[limit-1].ID.String()
	}
	ids := make([]uuid.UUID, len(roots))
	for i, c := range roots {
		ids[i] = c.ID
	}
	replies, err := q.ListWikiReplies(ctx, ids)
	if err != nil {
		return err
	}
	byRoot := map[uuid.UUID][]sqlc.WikiPageComment{}
	for _, c := range replies {
		byRoot[*c.ParentID] = append(byRoot[*c.ParentID], c)
	}
	out.Comments = make([]*v1.WikiPageComment, 0, len(roots)+len(replies))
	for _, root := range roots {
		out.Comments = append(out.Comments, commentProto(root))
		for _, c := range byRoot[root.ID] {
			out.Comments = append(out.Comments, commentProto(c))
		}
	}
	n, err := q.CountOpenWikiThreads(ctx, a.page.ID)
	if err != nil {
		return err
	}
	out.OpenThreads = uint32(max(n, 0)) //nolint:gosec // a count
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// orNil is the uuid-pointer form of an optional cursor.
func orNil(id *uuid.UUID) uuid.UUID {
	if id == nil {
		return uuid.Nil
	}
	return *id
}

// createComment: POST /api/wiki/pages/{id}/comments — a root (anchor) or a reply (parent_id; a
// reply to a reply goes to the root). WIKI_VIEW on the page is enough.
func (s *Service) createComment(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id", "page")
	if err != nil {
		return err
	}
	var req v1.CreateWikiPageCommentRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	body, err := commentBody(req.GetBody())
	if err != nil {
		return err
	}
	wanted, err := bodyMentions(body)
	if err != nil {
		return err
	}
	parent, err := optUUID(req.GetParentId(), "parentId")
	if err != nil {
		return err
	}
	var anchor []byte
	if parent == nil {
		if anchor, err = anchorJSON(req.GetAnchor()); err != nil {
			return err
		}
	} else if req.GetAnchor() != nil {
		return httpx.Validation("anchor", "a reply has no anchor: only a thread's root is anchored")
	}
	ctx := r.Context()
	a, err := resolve(r, s.db.Q, id) // 404 / 403 before the budget is spent
	if err != nil {
		return err
	}
	if err := commentable(ctx, s.db.Q, a); err != nil {
		return err
	}
	if err := s.takeComment(ctx, a.c.uid); err != nil {
		return err
	}
	var c, root sqlc.WikiPageComment
	var fresh []uuid.UUID
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if a, err = resolve(r, q, id); err != nil {
			return err
		}
		if err := commentable(ctx, q, a); err != nil {
			return err
		}
		if err := q.LockWikiPageComments(ctx, id); err != nil {
			return err
		}
		if parent == nil {
			n, err := q.CountWikiThreads(ctx, id)
			if err != nil {
				return err
			}
			if n >= MaxWikiThreads {
				return errTooMany
			}
		} else {
			p, err := q.GetWikiPageComment(ctx, *parent)
			if db.IsNotFound(err) || (err == nil && p.PageID != id) {
				return errNoComment
			}
			if err != nil {
				return err
			}
			if p.ParentID != nil { // one level: a reply to a reply belongs to the root
				if p, err = q.GetWikiPageComment(ctx, *p.ParentID); err != nil {
					return err
				}
			}
			root = p
			parent = &p.ID
		}
		mentions, err := mentionable(ctx, q, a.page.WorkspaceID, a.nodes(), wanted)
		if err != nil {
			return err
		}
		var notified []uuid.UUID
		notified, fresh = notifiedAfter(nil, mentions, a.c.uid)
		if mentions == nil {
			mentions = []uuid.UUID{}
		}
		c, err = q.InsertWikiPageComment(ctx, sqlc.InsertWikiPageCommentParams{PageID: id, ParentID: parent, AuthorID: &a.c.uid,
			Body: body, Anchor: anchor, Mentions: mentions, Notified: notified})
		if parent != nil && db.IsForeignKeyViolation(err) { // the thread was deleted meanwhile
			return errNoComment
		}
		if err != nil {
			return err
		}
		if parent == nil {
			root = c
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.publishComment(ctx, a, root.ID)
	s.notifyComment(ctx, a, c, root, fresh, nil)
	httpx.Write(w, http.StatusCreated, &v1.WikiPageCommentResponse{Comment: commentProto(c)})
	return nil
}

// pathComment loads {cid} as a comment of a page the caller sees, through q: 404 for an unknown
// comment and for one on a page the caller does not see.
func pathComment(r *http.Request, q *sqlc.Queries, lock bool) (sqlc.WikiPageComment, access, error) {
	id, err := httpx.PathUUID(r, "cid", "comment")
	if err != nil {
		return sqlc.WikiPageComment{}, access{}, err
	}
	get := q.GetWikiPageComment
	if lock {
		get = q.GetWikiPageCommentForUpdate
	}
	c, err := get(r.Context(), id)
	if db.IsNotFound(err) {
		return c, access{}, errNoComment
	}
	if err != nil {
		return c, access{}, err
	}
	a, err := resolve(r, q, c.PageID)
	if errors.Is(err, errNoPage) {
		return c, access{}, errNoComment
	}
	return c, a, err
}

// updateComment: PATCH /api/wiki/pages/{id}/comments/{cid} — the body of one's own comment (no
// time window); new mentions are notified.
func (s *Service) updateComment(w http.ResponseWriter, r *http.Request) error {
	var req v1.UpdateWikiPageCommentRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	var body string
	var wanted []uuid.UUID
	if req.Body != nil {
		var err error
		if body, err = commentBody(req.GetBody()); err != nil {
			return err
		}
		if wanted, err = bodyMentions(body); err != nil {
			return err
		}
	}
	ctx := r.Context()
	c, a, err := pathComment(r, s.db.Q, false)
	if err != nil {
		return err
	}
	if err := commentable(ctx, s.db.Q, a); err != nil {
		return err
	}
	if c.AuthorID == nil || *c.AuthorID != a.c.uid {
		return errNotAuthor
	}
	if req.Body == nil {
		httpx.Write(w, http.StatusOK, &v1.WikiPageCommentResponse{Comment: commentProto(c)})
		return nil
	}
	if err := s.takeComment(ctx, a.c.uid); err != nil {
		return err
	}
	var root sqlc.WikiPageComment
	var fresh []uuid.UUID
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if c, a, err = pathComment(r, q, true); err != nil {
			return err
		}
		if err := commentable(ctx, q, a); err != nil {
			return err
		}
		if c.AuthorID == nil || *c.AuthorID != a.c.uid {
			return errNotAuthor
		}
		if body == c.Body {
			root = c
			if c.ParentID != nil {
				if root, err = q.GetWikiPageComment(ctx, *c.ParentID); err != nil {
					return err
				}
			}
			return nil
		}
		mentions, err := mentionable(ctx, q, a.page.WorkspaceID, a.nodes(), wanted)
		if err != nil {
			return err
		}
		if mentions == nil {
			mentions = []uuid.UUID{}
		}
		var notified []uuid.UUID
		notified, fresh = notifiedAfter(c.Notified, mentions, a.c.uid)
		if c, err = q.UpdateWikiPageCommentBody(ctx, sqlc.UpdateWikiPageCommentBodyParams{ID: c.ID, Body: body, Mentions: mentions, Notified: notified}); err != nil {
			return err
		}
		root = c
		if c.ParentID != nil {
			if root, err = q.GetWikiPageComment(ctx, *c.ParentID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.publishComment(ctx, a, root.ID)
	s.notifyComment(ctx, a, c, root, fresh, nil)
	httpx.Write(w, http.StatusOK, &v1.WikiPageCommentResponse{Comment: commentProto(c)})
	return nil
}

// deleteComment: DELETE /api/wiki/pages/{id}/comments/{cid} — one's own comment; a root with
// replies is kept (409), a reply goes alone.
func (s *Service) deleteComment(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var c sqlc.WikiPageComment
	var a access
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		var err error
		if c, a, err = pathComment(r, q, true); err != nil {
			return err
		}
		if err := commentable(ctx, q, a); err != nil {
			return err
		}
		if c.AuthorID == nil || *c.AuthorID != a.c.uid {
			return errNotAuthor
		}
		if c.ParentID == nil {
			n, err := q.CountWikiCommentReplies(ctx, &c.ID)
			if err != nil {
				return err
			}
			if n > 0 {
				return errHasReplies
			}
		}
		n, err := q.DeleteWikiPageComment(ctx, c.ID)
		if err != nil {
			return err
		}
		if n == 0 {
			return errNoComment
		}
		return nil
	})
	if err != nil {
		return err
	}
	if c.ParentID == nil {
		s.publishCommentRemove(ctx, a, c.ID)
	} else {
		s.publishComment(ctx, a, *c.ParentID)
	}
	httpx.NoContent(w)
	return nil
}

// resolveComment: POST /api/wiki/pages/{id}/comments/{cid}/resolve|unresolve — a root, by the
// author of the thread or WIKI_MANAGE.
func (s *Service) resolveOn(w http.ResponseWriter, r *http.Request) error {
	return s.resolveComment(w, r, true)
}
func (s *Service) resolveOff(w http.ResponseWriter, r *http.Request) error {
	return s.resolveComment(w, r, false)
}

func (s *Service) resolveComment(w http.ResponseWriter, r *http.Request, resolved bool) error {
	ctx := r.Context()
	var c, root sqlc.WikiPageComment
	var a access
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		var err error
		if c, a, err = pathComment(r, q, true); err != nil {
			return err
		}
		if err := commentable(ctx, q, a); err != nil {
			return err
		}
		if c.ParentID != nil {
			return errNotARoot
		}
		root = c
		if (c.AuthorID == nil || *c.AuthorID != a.c.uid) && !a.manage() {
			return errCantResolve
		}
		if c, err = q.ResolveWikiThread(ctx, sqlc.ResolveWikiThreadParams{ID: c.ID, Resolved: resolved, ResolvedBy: &a.c.uid}); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.publishComment(ctx, a, root.ID)
	if resolved {
		s.notifyComment(ctx, a, c, root, nil, &root)
	}
	httpx.Write(w, http.StatusOK, &v1.WikiPageCommentResponse{Comment: commentProto(c)})
	return nil
}

// publishComment sends WIKI_PAGE_COMMENTS_UPDATE with the whole thread and the page's chain (the
// gateway delivers it to members with WIKI_VIEW only).
func (s *Service) publishComment(ctx context.Context, a access, root uuid.UUID) {
	thread, err := s.db.Q.ListWikiThread(ctx, root)
	if err != nil {
		slog.WarnContext(ctx, "wiki: comment thread", "root_id", root, "err", err)
		return
	}
	if len(thread) == 0 {
		s.publishCommentRemove(ctx, a, root)
		return
	}
	u := &v1.WikiPageCommentsUpdate{WorkspaceId: a.page.WorkspaceID.String(), PageId: a.page.ID.String(),
		Action: v1.WikiPageCommentAction_WIKI_PAGE_COMMENT_ACTION_UPSERT, Root: commentProto(thread[0]),
		Replies: make([]*v1.WikiPageComment, 0, max(len(thread)-1, 0)), Access: wikiacl.Levels(a.nodes())}
	for _, c := range thread[1:] {
		u.Replies = append(u.Replies, commentProto(c))
	}
	s.publish(ctx, a.page.WorkspaceID, []*v1.DispatchEvent{{Event: &v1.DispatchEvent_WikiPageCommentsUpdate{WikiPageCommentsUpdate: u}}})
}

// publishCommentRemove is the event of a deleted thread.
func (s *Service) publishCommentRemove(ctx context.Context, a access, root uuid.UUID) {
	s.publish(ctx, a.page.WorkspaceID, []*v1.DispatchEvent{{Event: &v1.DispatchEvent_WikiPageCommentsUpdate{WikiPageCommentsUpdate: &v1.WikiPageCommentsUpdate{
		WorkspaceId: a.page.WorkspaceID.String(), PageId: a.page.ID.String(),
		Action: v1.WikiPageCommentAction_WIKI_PAGE_COMMENT_ACTION_DELETE,
		RootId: root.String(),
		Access: wikiacl.Levels(a.nodes()),
	}}}})
}

// notifyComment sends WIKI_PAGE_COMMENT_NOTICE: to the freshly mentioned users of comment c
// (thread root) and — resolved != nil marking a resolution — to the root's author, by their
// workspace level and mute (notifications.WikiCommentNotifies); the text only where
// notifications.WikiCommentText allows it. Best effort, after the commit.
func (s *Service) notifyComment(ctx context.Context, a access, c, root sqlc.WikiPageComment, users []uuid.UUID, resolved *sqlc.WikiPageComment) {
	// The freshly @mentioned of this comment (the first slice): they keep the mention's kind even
	// when they are also the root's author (a reply in their thread) or the resolved thread's.
	mentioned := slices.Clone(users)
	// A reply in the root author's own thread notices them too (once; a mention of them already did).
	if resolved == nil && c.ParentID != nil && root.AuthorID != nil {
		if !slices.Contains(users, *root.AuthorID) && *root.AuthorID != a.c.uid {
			users = append(slices.Clone(users), *root.AuthorID)
		}
	}
	if resolved != nil && resolved.AuthorID != nil && *resolved.AuthorID != a.c.uid && !slices.Contains(users, *resolved.AuthorID) {
		users = append(slices.Clone(users), *resolved.AuthorID)
	}
	if len(users) == 0 {
		return
	}
	facts, err := s.db.Q.WikiCommentMentionFacts(ctx, sqlc.WikiCommentMentionFactsParams{UserIds: users, WorkspaceID: a.page.WorkspaceID})
	if err != nil {
		slog.WarnContext(ctx, "wiki: comment facts", "comment_id", c.ID, "err", err)
		return
	}
	private := perm.RestrictedIn(a.nodes())
	rootAuthor := root.AuthorID
	for _, f := range facts {
		wf := notifications.WikiCommentFacts{Level: notifications.LevelFromDB(f.Level, v1.NotificationLevel_NOTIFICATION_LEVEL_MENTIONS),
			Muted: f.Muted, HideText: f.HideMessageTextInNotifications, Private: private}
		if !notifications.WikiCommentNotifies(wf) {
			continue
		}
		kind := v1.WikiPageCommentNoticeKind_WIKI_PAGE_COMMENT_NOTICE_KIND_MENTION
		if !slices.Contains(mentioned, f.UserID) && resolved != nil && resolved.AuthorID != nil && f.UserID == *resolved.AuthorID {
			kind = v1.WikiPageCommentNoticeKind_WIKI_PAGE_COMMENT_NOTICE_KIND_RESOLVED
		} else if !slices.Contains(mentioned, f.UserID) && resolved == nil && c.ParentID != nil && rootAuthor != nil && f.UserID == *rootAuthor {
			kind = v1.WikiPageCommentNoticeKind_WIKI_PAGE_COMMENT_NOTICE_KIND_REPLY
		}
		n := &v1.WikiPageCommentNotice{WorkspaceId: a.page.WorkspaceID.String(), PageId: a.page.ID.String(), PageTitle: a.page.Title,
			CommentId: c.ID.String(), ThreadId: root.ID.String(), ActorId: a.c.uid.String(), Kind: kind}
		if notifications.WikiCommentText(wf) {
			n.Text = clip(c.Body, noticeText)
		}
		s.ev.User(ctx, f.UserID, &v1.DispatchEvent{Event: &v1.DispatchEvent_WikiPageCommentNotice{WikiPageCommentNotice: n}})
	}
}

// publicComments: GET /api/public/wiki/{code}/comments[?page=] — the threads of a public page,
// anonymous and read-only (the marks resolve against the state stream the page already reads).
func (s *Service) publicComments(w http.ResponseWriter, r *http.Request) error {
	row, err := s.linked(w, r, s.LinkReadLimit)
	if err != nil {
		return err
	}
	br, err := s.branch(r.Context(), row.WikiLink)
	if err != nil {
		return err
	}
	page, err := s.target(r, row, br)
	if err != nil {
		return err
	}
	rows, err := s.db.Q.ListPublicWikiComments(r.Context(), page.ID)
	if err != nil {
		return err
	}
	out := &v1.PublicWikiCommentsResponse{Comments: make([]*v1.PublicWikiComment, 0, len(rows))}
	for _, c := range rows {
		name := ""
		if c.AuthorName != nil {
			name = *c.AuthorName
		}
		out.Comments = append(out.Comments, &v1.PublicWikiComment{Id: c.ID.String(), ParentId: idp(c.ParentID), AuthorName: name,
			Body: c.Body, Resolved: c.ResolvedAt != nil, CreatedAt: timestamppb.New(c.CreatedAt), Anchor: jsonStruct(c.Anchor)})
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}
