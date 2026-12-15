package boards

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/redis/rueidis"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/billing"
	"github.com/calaba/calaba/server/internal/boards/vcs"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/plans"
	"github.com/calaba/calaba/server/internal/redisx"
	"github.com/calaba/calaba/server/internal/sealbox"
)

// Git links (ADR-0060 §4): a board accepts the webhooks of one repository hosting (GitHub,
// GitLab, Gitea / Forgejo) at a public, signed address; task keys of the board in branch names,
// pull / merge requests and commit messages become task_git_links, a journal entry "git" (rule
// trigger `git`, board webhook task.updated) and TASK_GIT_LINKS_UPDATE.

const (
	repoDedupTTL    = 24 * time.Hour
	repoMaxLinks    = 50
	repoMinSecret   = 16
	repoMaxSecret   = 256
	repoPlanFeature = automationsFeature
)

// repoHooks holds the sealed-secret box, the per-board rate limit and the delivery dedup store.
type repoHooks struct {
	box   *sealbox.Box
	token *sealbox.Box // GitLab API tokens of the backlink (board task #101)
	redis rueidis.Client
	limit Limiter
}

// EnableGit turns on the Git webhooks of boards: secret seals the hook secrets (JWT_SECRET, like
// the board webhook); r (may be nil in tests) dedups deliveries and rate-limits 60 per minute
// per board.
func (s *Service) EnableGit(r rueidis.Client, secret []byte) {
	h := &repoHooks{box: sealbox.New("calaba/board-git/v1", secret), token: sealbox.New("calaba/board-git-token/v1", secret), redis: r}
	if r != nil {
		h.limit = redisx.NewRateLimiter(r, "rl:board-git:", 60, 60)
	}
	s.repo = h
}

func (s *Service) repoRoutes(mux httpx.Router, wrap func(http.Handler) http.Handler) {
	h := func(pattern string, f func(http.ResponseWriter, *http.Request) error) {
		mux.Handle(pattern, wrap(httpx.HandlerFunc(f)))
	}
	h("GET /api/boards/{id}/git", s.getRepoHook)
	h("PUT /api/boards/{id}/git", s.setRepoHook)
	h("DELETE /api/boards/{id}/git", s.deleteRepoHook)
	h("PATCH /api/boards/{id}/git", s.patchRepoHook)
	// Public: the hosting authenticates with the signature (like POST /api/rtc/webhook).
	mux.Handle("POST /api/git/boards/{id}/{provider}", httpx.HandlerFunc(s.repoInbound))
}

var providerNames = map[v1.GitProvider]string{
	v1.GitProvider_GIT_PROVIDER_GITHUB: vcs.GitHub,
	v1.GitProvider_GIT_PROVIDER_GITLAB: vcs.GitLab,
	v1.GitProvider_GIT_PROVIDER_GITEA:  vcs.Gitea,
}

func providerProto(s string) v1.GitProvider {
	for k, v := range providerNames {
		if v == s {
			return k
		}
	}
	return v1.GitProvider_GIT_PROVIDER_UNSPECIFIED
}

// repoBoard resolves the board of a Git settings route: MANAGE_BOARD on it and
// MANAGE_INTEGRATIONS of the workspace (the secret and an inbound channel are integrations);
// bots by the same bits (ADR-0109).
func (s *Service) repoBoard(r *http.Request, write bool) (uuid.UUID, perm.BoardAccess, error) {
	if s.repo == nil {
		return uuid.Nil, perm.BoardAccess{}, httpx.Unavailable(nil)
	}
	id, acc, err := pathBoard(r, !write)
	if err != nil {
		return id, acc, err
	}
	if !acc.Bits.Has(perm.ManageBoard) {
		return id, acc, httpx.Forbidden("MANAGE_BOARD required")
	}
	if !acc.Member.Workspace().Has(perm.ManageIntegrations) {
		return id, acc, httpx.Forbidden("MANAGE_INTEGRATIONS required")
	}
	if write {
		return id, acc, writable(acc)
	}
	return id, acc, nil
}

func (s *Service) repoPB(g sqlc.BoardGit) *v1.BoardGit {
	return &v1.BoardGit{BoardId: g.BoardID.String(), Provider: providerProto(g.Provider), HasSecret: len(g.SecretEnc) > 0,
		Url:         strings.TrimRight(s.PublicURL, "/") + "/api/git/boards/" + g.BoardID.String() + "/" + g.Provider,
		LastEventAt: tsp(g.LastEventAt), EventsCount: uint32(max(g.EventsCount, 0)), LastError: g.LastError, //nolint:gosec // a count
		CreatedBy: idp(g.CreatedBy), CreatedAt: timestamppb.New(g.CreatedAt),
		Backlink: g.Backlink, HasApiToken: len(g.ApiTokenEnc) > 0, GitlabUrl: g.GitlabUrl, BacklinkError: backlinkStatus(g)}
}

// getRepoHook: GET /api/boards/{id}/git (never the secret).
func (s *Service) getRepoHook(w http.ResponseWriter, r *http.Request) error {
	id, _, err := s.repoBoard(r, false)
	if err != nil {
		return err
	}
	g, err := s.db.Q.GetBoardGit(r.Context(), id)
	if db.IsNotFound(err) {
		httpx.Write(w, http.StatusOK, &v1.BoardGitResponse{})
		return nil
	}
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.BoardGitResponse{Git: s.repoPB(g)})
	return nil
}

// setRepoHook: PUT /api/boards/{id}/git — creates or replaces; the secret is returned once.
func (s *Service) setRepoHook(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := s.repoBoard(r, true)
	if err != nil {
		return err
	}
	if ok, err := s.automationsAllowed(r.Context(), acc.WorkspaceID); err != nil {
		return err
	} else if !ok {
		return plans.FeatureError(repoPlanFeature)
	}
	var req v1.SetBoardGitRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	provider, ok := providerNames[req.GetProvider()]
	if !ok {
		return httpx.Validation("provider", "provider must be GITHUB, GITLAB or GITEA")
	}
	secret := req.GetSecret()
	if secret == "" {
		b := make([]byte, 32)
		if _, err := rand.Read(b); err != nil {
			return err
		}
		secret = base64.RawURLEncoding.EncodeToString(b)
	} else if n := utf8.RuneCountInString(secret); n < repoMinSecret || n > repoMaxSecret {
		return httpx.Validation("secret", "secret must be 16..256 characters (or empty to generate one)")
	}
	sealed, err := s.repo.box.Seal([]byte(secret))
	if err != nil {
		return err
	}
	me := uid(r)
	var g sqlc.BoardGit
	if err := s.tx(r.Context(), func(q *sqlc.Queries, _ pgx.Tx) error {
		g, err = q.UpsertBoardGit(r.Context(), sqlc.UpsertBoardGitParams{BoardID: id, Provider: provider, SecretEnc: sealed, CreatedBy: &me})
		return err
	}); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.BoardGitResponse{Git: s.repoPB(g), Secret: secret})
	return nil
}

// deleteRepoHook: DELETE /api/boards/{id}/git (the links stay).
func (s *Service) deleteRepoHook(w http.ResponseWriter, r *http.Request) error {
	id, _, err := s.repoBoard(r, true)
	if err != nil {
		return err
	}
	if err := s.tx(r.Context(), func(q *sqlc.Queries, _ pgx.Tx) error {
		n, err := q.DeleteBoardGit(r.Context(), id)
		if err == nil && n == 0 {
			err = httpx.NotFound("git")
		}
		return err
	}); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

// repoInbound: POST /api/git/boards/{id}/{provider} — a delivery of the repository hosting.
// Order: the board's setup (404), the body (≤ 1 MB, 413), the signature (401), the rate limit
// (429), the event (204 when unused), the dedup by body hash, then one transaction.
func (s *Service) repoInbound(w http.ResponseWriter, r *http.Request) error {
	if s.repo == nil {
		return httpx.NotFound("git")
	}
	ctx := r.Context()
	id, err := uuid.Parse(r.PathValue("id"))
	provider := r.PathValue("provider")
	if err != nil || !vcs.Valid(provider) {
		return httpx.NotFound("git")
	}
	g, err := s.db.Q.GetBoardGit(ctx, id)
	if db.IsNotFound(err) || (err == nil && g.Provider != provider) {
		return httpx.NotFound("git")
	}
	if err != nil {
		return err
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, vcs.MaxBody))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return httpx.Coded(http.StatusRequestEntityTooLarge, v1.ErrorCode_ERROR_CODE_BAD_REQUEST, "the body is larger than 1 MB")
		}
		return httpx.BadRequest("unreadable body")
	}
	secret, err := s.repo.box.Open(g.SecretEnc)
	if err != nil {
		return err
	}
	if !vcs.Verify(provider, r.Header, body, secret) {
		return httpx.Unauthenticated("bad signature")
	}
	if s.repo.limit != nil {
		if err := s.repo.limit.Take(ctx, id.String()); err != nil {
			return err
		}
	}
	ev, err := vcs.Parse(provider, vcs.EventName(provider, r.Header), body)
	if err != nil {
		s.repoStatus(ctx, id, "malformed "+provider+" payload")
		return httpx.BadRequest("malformed payload")
	}
	b, err := s.db.Q.GetBoard(ctx, id)
	if err != nil {
		return err
	}
	if b.ArchivedAt != nil {
		httpx.NoContent(w)
		return nil
	}
	if err := s.plans.CheckBillingOpen(ctx, s.db.Q, b.WorkspaceID); err != nil {
		if !errors.Is(err, billing.ErrWorkspaceBillingSuspended) {
			return err
		}
		s.repoStatus(ctx, id, "the workspace is suspended for unpaid billing")
		httpx.NoContent(w)
		return nil
	}
	if ok, err := s.automationsAllowed(ctx, b.WorkspaceID); err != nil {
		return err
	} else if !ok {
		s.repoStatus(ctx, id, "the workspace's plan does not include automations")
		httpx.NoContent(w)
		return nil
	}
	if ev == nil {
		s.repoStatus(ctx, id, "") // ping and unused events: the hook works
		httpx.NoContent(w)
		return nil
	}
	key, fresh, err := s.claimDelivery(ctx, id, provider, body)
	if err != nil {
		return err
	}
	if !fresh {
		httpx.NoContent(w)
		return nil
	}
	if err := s.applyRepoEvent(context.WithoutCancel(ctx), b, g, ev); err != nil {
		s.releaseDelivery(ctx, key)
		return err
	}
	httpx.NoContent(w)
	return nil
}

// claimDelivery remembers a delivery for 24 h by the hash of its signed body; fresh = not seen
// before (no Valkey: always fresh). Not by the delivery id header: it is outside the signature,
// so a captured delivery replayed with a new id (or none) would apply again; a redelivery by the
// hosting carries the same body and is a repeat too.
func (s *Service) claimDelivery(ctx context.Context, board uuid.UUID, provider string, body []byte) (string, bool, error) {
	if s.repo.redis == nil {
		return "", true, nil
	}
	h := sha256.New()
	h.Write([]byte(provider + "\x00"))
	h.Write(body)
	key := redisx.Key("boards:git:delivery:" + board.String() + ":" + hex.EncodeToString(h.Sum(nil)[:16]))
	err := s.repo.redis.Do(ctx, s.repo.redis.B().Set().Key(key).Value("1").Nx().Ex(repoDedupTTL).Build()).Error()
	if rueidis.IsRedisNil(err) {
		return key, false, nil
	}
	return key, err == nil, err
}

func (s *Service) releaseDelivery(ctx context.Context, key string) {
	if key != "" && s.repo.redis != nil {
		_ = s.repo.redis.Do(context.WithoutCancel(ctx), s.repo.redis.B().Del().Key(key).Build()).Error()
	}
}

// repoStatus records a delivery on the board's setup (last_error "" = fine).
func (s *Service) repoStatus(ctx context.Context, board uuid.UUID, lastErr string) {
	ctx = context.WithoutCancel(ctx)
	if err := s.tx(ctx, func(q *sqlc.Queries, _ pgx.Tx) error {
		return q.RecordBoardGitEvent(ctx, sqlc.RecordBoardGitEventParams{BoardID: board, LastError: lastErr})
	}); err != nil {
		slog.WarnContext(ctx, "boards: git status", "board", board, "err", err)
	}
}

// applyRepoEvent writes the links of a Git event to the board's tasks in one transaction (with
// their journal entries, the board webhook and the rules) and publishes them.
func (s *Service) applyRepoEvent(ctx context.Context, b sqlc.Board, g sqlc.BoardGit, ev *vcs.Event) error {
	mode := s.backlinkMode(g)
	var notes []backlinkNote
	links := vcs.Links(ev, b.Key)
	var order []int32
	by := map[int32][]vcs.Link{}
	for _, l := range links {
		if _, ok := by[l.Number]; !ok {
			order = append(order, l.Number)
		}
		by[l.Number] = append(by[l.Number], l)
	}
	var c change
	var touched []taskRow
	err := s.taskTx(ctx, &c, func(q *sqlc.Queries, tx pgx.Tx) error {
		touched, notes = touched[:0], notes[:0]
		for _, n := range order {
			row, err := q.GetTaskByNumber(ctx, sqlc.GetTaskByNumberParams{WorkspaceID: b.WorkspaceID, Key: b.Key, Number: n})
			if db.IsNotFound(err) {
				continue
			}
			if err != nil {
				return err
			}
			t, ok, err := taskByID(ctx, tx, row.ID, true)
			if err != nil {
				return err
			}
			if !ok || t.BoardID != b.ID || t.ArchivedAt != nil {
				continue
			}
			changed, err := s.linkTask(ctx, q, t, ev, by[n], &c, mode, &notes)
			if err != nil {
				return err
			}
			if changed {
				touched = append(touched, t)
			}
		}
		return q.RecordBoardGitEvent(ctx, sqlc.RecordBoardGitEventParams{BoardID: b.ID, LastError: ""})
	})
	if err != nil {
		return err
	}
	for i, t := range touched {
		if !s.publishGitLinks(ctx, t) {
			continue
		}
		if i == 0 {
			for _, o := range touched[1:] {
				c.tasks = append(c.tasks, o.ID)
			}
			s.publish(ctx, t.ID, &c, false)
		}
	}
	s.postBacklinks(ctx, g, mode, notes)
	return nil
}

// linkTask upserts the links of one task and journals what changed: one "git" entry per new
// branch / changed pull request, one per push for the new commits. Reports whether anything
// changed.
// mode and notes: the backlink (backlink.go) — a merge request newly linked by a driving key
// (never a bare mention) gets a note; when one is due, the link remembers it (vcs.NoteKey).
func (s *Service) linkTask(ctx context.Context, q *sqlc.Queries, t taskRow, ev *vcs.Event, ls []vcs.Link, c *change, mode backlinkMode,
	notes *[]backlinkNote) (bool, error) {
	changed := false
	var commits, mentioned []any // new commits: the task's own (COMMIT_PUSHED) and mentions (no event, CBF-315)
	for _, l := range ls {
		prev, err := q.GetTaskGitLink(ctx, sqlc.GetTaskGitLinkParams{TaskID: t.ID, Kind: l.Kind, Provider: ev.Provider, Repo: ev.Repo, Ref: l.Ref})
		existed := err == nil
		if err != nil && !db.IsNotFound(err) {
			return false, err
		}
		if !existed {
			// Removed from the task by hand (CBF-315): no delivery brings it back.
			dismissed, err := q.IsTaskGitLinkDismissed(ctx, sqlc.IsTaskGitLinkDismissedParams{TaskID: t.ID, Kind: l.Kind, Provider: ev.Provider,
				Repo: ev.Repo, Ref: l.Ref})
			if err != nil {
				return false, err
			}
			if dismissed {
				continue
			}
		}
		event, seen, differs := vcs.Apply(vcs.Prior{Found: existed, State: prev.State, Title: prev.Title, URL: prev.Url, Draft: prev.Draft,
			Mention: prev.Mention, Seen: prev.Seen, SHAs: prev.MergeShas, Diff: storedDiff(prev)}, l)
		if !differs {
			continue // a repeat (or a commit seen on another branch)
		}
		if mode != backlinkOff && l.Kind == vcs.KindPR && !existed && !l.Mention && !slices.Contains(seen, vcs.NoteKey) {
			if mode == backlinkReady {
				seen = append(seen, vcs.NoteKey) // one note per merge request and task, whatever the redeliveries
			}
			*notes = append(*notes, backlinkNote{key: TaskKey(t.BoardKey, t.Number), title: t.Title, iid: l.Ref, mr: l.URL, repo: ev.Repo})
		}
		up := sqlc.UpsertTaskGitLinkParams{TaskID: t.ID, Kind: l.Kind, Provider: ev.Provider, Repo: ev.Repo,
			Ref: l.Ref, Title: l.Title, Url: l.URL, State: l.State, Author: l.Author, Draft: l.Draft, Seen: seen, MergeShas: l.SHAs,
			// A commit stays a mention (CBF-315): GitLab re-sends a merged branch's commits on the push
			// to main without a «distinct» flag, and they must not become the mentioned task's own.
			Mention: l.Mention || (existed && prev.Mention && l.Kind == vcs.KindCommit)}
		if d := l.Diff; d != nil {
			up.ChangedFiles, up.Additions, up.Deletions = &d.Files, &d.Additions, &d.Deletions
		}
		link, err := q.UpsertTaskGitLink(ctx, up)
		if err != nil {
			return false, err
		}
		if existed && event == "" && prev.State == l.State && prev.Title == l.Title && prev.Url == l.URL && prev.Draft == l.Draft {
			if prev.Mention != l.Mention && l.Kind == vcs.KindPR {
				changed = true // adopted or demoted (CBF-315): shown with its new mark, not journaled
			}
			// Only the one-shot keys changed (an approval withdrawn, a reviewer removed): nothing to
			// show. A new size is shown (the links go out again) but not journaled.
			if l.Diff != nil && !sameDiff(storedDiff(prev), l.Diff) {
				changed = true
			}
			continue
		}
		changed = true
		if l.Kind == vcs.KindCommit {
			if !existed {
				entry := map[string]any{"sha": link.Ref, "title": link.Title, "url": link.Url}
				if link.Mention {
					mentioned = append(mentioned, entry)
				} else {
					commits = append(commits, entry)
				}
			}
			continue
		}
		var before map[string]any
		if existed {
			before = map[string]any{"state": prev.State, "title": prev.Title}
			if l.Kind == vcs.KindPR {
				before["draft"] = prev.Draft
			}
		}
		after := map[string]any{"event": event, "kind": link.Kind, "provider": link.Provider, "repo": link.Repo, "ref": link.Ref,
			"title": link.Title, "url": link.Url, "state": link.State, "branch": l.Branch, "author": l.Actor}
		if l.Kind == vcs.KindPR {
			after["target_branch"], after["draft"] = l.Target, l.Draft
			if len(l.Users) > 0 && event != "" {
				after["users"] = l.Users
			}
		}
		if err := c.recordAs(ctx, q, t, nil, "git", before, after); err != nil {
			return false, err
		}
	}
	for _, e := range []struct {
		event string
		list  []any
	}{{vcs.EventCommitPushed, commits}, {"", mentioned}} { // "": a mention fires no rule
		if len(e.list) == 0 {
			continue
		}
		if err := c.recordAs(ctx, q, t, nil, "git", nil, map[string]any{"event": e.event, "kind": vcs.KindCommit,
			"provider": ev.Provider, "repo": ev.Repo, "ref": ev.Branch, "commits": e.list, "branch": ev.Branch, "author": ev.Author}); err != nil {
			return false, err
		}
	}
	if !changed {
		return false, nil
	}
	if _, err := q.TrimTaskGitLinks(ctx, t.ID); err != nil {
		return false, err
	}
	return true, q.TouchTask(ctx, t.ID)
}

var linkKinds = map[string]v1.TaskGitLinkKind{
	vcs.KindBranch: v1.TaskGitLinkKind_TASK_GIT_LINK_KIND_BRANCH,
	vcs.KindPR:     v1.TaskGitLinkKind_TASK_GIT_LINK_KIND_PR,
	vcs.KindCommit: v1.TaskGitLinkKind_TASK_GIT_LINK_KIND_COMMIT,
}

var linkStates = map[string]v1.TaskGitLinkState{
	vcs.StateOpen:   v1.TaskGitLinkState_TASK_GIT_LINK_STATE_OPEN,
	vcs.StateMerged: v1.TaskGitLinkState_TASK_GIT_LINK_STATE_MERGED,
	vcs.StateClosed: v1.TaskGitLinkState_TASK_GIT_LINK_STATE_CLOSED,
}

// publishGitLinks sends the task's links (TASK_GIT_LINKS_UPDATE); false when they cannot be read.
func (s *Service) publishGitLinks(ctx context.Context, t taskRow) bool {
	ls, err := s.db.Q.ListTaskGitLinks(ctx, t.ID)
	if err != nil {
		return false
	}
	s.ev.Workspace(ctx, t.WorkspaceID, &v1.DispatchEvent{Event: &v1.DispatchEvent_TaskGitLinksUpdate{TaskGitLinksUpdate: &v1.TaskGitLinksUpdate{
		WorkspaceId: t.WorkspaceID.String(), BoardId: t.BoardID.String(), TaskId: t.ID.String(), Links: gitLinks(ls),
		Count: uint32(len(ls))}}}) //nolint:gosec // ≤ 50
	return true
}

// unlinkGit removes one Git link from a task (CBF-315): DELETE /api/tasks/{id}/git-links/{link},
// whoever may edit the task. The link is remembered (task_git_link_dismissals): a redelivery or a
// later event of the same branch / pull request / commit does not bring it back, so it no longer
// fires the task's rules nor brings the task into a release. The task's past releases stay. A
// "git" journal entry (event UNLINKED); a repeat (the link is gone) changes nothing.
func (s *Service) unlinkGit(w http.ResponseWriter, r *http.Request) error {
	linkID, err := uuid.Parse(r.PathValue("link"))
	if err != nil {
		return httpx.Validation("link", "invalid link id")
	}
	me := uid(r)
	var c change
	var t taskRow
	removed := false
	err = s.taskTx(r.Context(), &c, func(q *sqlc.Queries, tx pgx.Tx) error {
		var acc perm.BoardAccess
		var err error
		if t, acc, err = s.loadTask(r, tx, true); err != nil {
			return err
		}
		if err := requireEdit(r.Context(), q, acc, t, me); err != nil {
			return err
		}
		l, err := q.GetTaskGitLinkByID(r.Context(), sqlc.GetTaskGitLinkByIDParams{ID: linkID, TaskID: t.ID})
		if db.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err := q.DeleteTaskGitLink(r.Context(), sqlc.DeleteTaskGitLinkParams{ID: l.ID, TaskID: t.ID}); err != nil {
			return err
		}
		if err := q.DismissTaskGitLink(r.Context(), sqlc.DismissTaskGitLinkParams{TaskID: t.ID, Kind: l.Kind, Provider: l.Provider, Repo: l.Repo,
			Ref: l.Ref, CreatedBy: &me}); err != nil {
			return err
		}
		removed = true
		link := map[string]any{"kind": l.Kind, "provider": l.Provider, "repo": l.Repo, "ref": l.Ref, "title": l.Title, "url": l.Url, "state": l.State}
		after := maps.Clone(link)
		after["event"] = vcs.EventUnlinked
		if err := c.record(r.Context(), q, t, me, "git", link, after); err != nil {
			return err
		}
		return q.TouchTask(r.Context(), t.ID)
	})
	if err != nil {
		return err
	}
	if removed {
		s.publishGitLinks(r.Context(), t)
		s.publish(r.Context(), t.ID, &c, false)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func gitLinks(ls []sqlc.TaskGitLink) []*v1.TaskGitLink {
	out := make([]*v1.TaskGitLink, len(ls))
	for i, l := range ls {
		out[i] = &v1.TaskGitLink{Id: l.ID.String(), TaskId: l.TaskID.String(), Kind: linkKinds[l.Kind], Provider: providerProto(l.Provider),
			Repo: l.Repo, Ref: l.Ref, Title: l.Title, Url: l.Url, State: linkStates[l.State], Author: l.Author,
			CreatedAt: timestamppb.New(l.CreatedAt), UpdatedAt: timestamppb.New(l.UpdatedAt), Draft: l.Draft && l.Kind == vcs.KindPR,
			Mention: l.Mention}
		if d := storedDiff(l); d != nil {
			out[i].Diff = &v1.TaskGitLinkDiff{Files: d.Files, Additions: d.Additions, Deletions: d.Deletions}
		}
	}
	return out
}

// storedDiff is a stored link's pull request size; nil until a delivery carried all three numbers.
func storedDiff(l sqlc.TaskGitLink) *vcs.Diff {
	if l.ChangedFiles == nil || l.Additions == nil || l.Deletions == nil {
		return nil
	}
	return &vcs.Diff{Files: *l.ChangedFiles, Additions: *l.Additions, Deletions: *l.Deletions}
}

func sameDiff(a, b *vcs.Diff) bool {
	return (a == nil) == (b == nil) && (a == nil || *a == *b)
}
