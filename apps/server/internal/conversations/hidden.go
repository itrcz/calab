package conversations

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// Hidden remarks (ADR-0200 §7): hidden, not deleted — the text and the audio stay in the database
// and the store, and no reader gets them (Shown in access.go, in every statement that reads
// them). Hiding a remark or bringing it back rebuilds, in the same commit, what was made of the
// conversation's text: the transcript, the chunks over the remark, the summary. The hidden text
// leaves the server by revealRemark alone, for the workspace owner, journaled.

// Journal kinds of hidden remarks (room_recording_policy_log.kind, 00207): the ids, never the text.
const (
	KindRemarkHide   = "remark_hide"
	KindRemarkUnhide = "remark_unhide"
	KindRemarkReveal = "remark_reveal"
)

// remarkRequest is a request about one remark by a person who may read something of its room.
type remarkRequest struct {
	conv   sqlc.CrrConversation
	remark uuid.UUID
	v      Viewer
	// manage: they manage the room's recordings; owner: the workspace owner where nothing is
	// private from them (a private room — only with «Владелец видит приватное»).
	manage, owner bool
	actor         uuid.UUID
}

// remarkOf resolves {id} and {rid}: 404 for whoever reads nothing of the conversation's room, and
// for guests, bots and agents (the routes are closed to those before: botroutes.go).
func (s *Service) remarkOf(r *http.Request) (remarkRequest, error) {
	c, acc, v, manage, err := s.conversationAccess(r)
	if err != nil {
		return remarkRequest{}, err
	}
	rid, err := httpx.PathUUID(r, "rid", "remark")
	if err != nil {
		return remarkRequest{}, err
	}
	if v.Empty() || Agent(r.Context()) {
		return remarkRequest{}, httpx.NotFound("conversation")
	}
	return remarkRequest{conv: c, remark: rid, v: v, manage: manage,
		owner: acc.Role == perm.RoleOwner && !acc.NoBypass(), actor: auth.MustFromContext(r.Context()).UserID}, nil
}

// journal is what the journal keeps of an action on the remark.
func (x remarkRequest) journal(ctx context.Context, q *sqlc.Queries, kind string) error {
	return crr.Log(ctx, q, x.conv.WorkspaceID, &x.conv.RoomID, x.actor, kind, nil,
		map[string]any{"conversation_id": x.conv.ID, "remark_id": x.remark})
}

// hideRemark: POST /api/conversations/{id}/remarks/{rid}/hide — the author, their own remark while
// they read it; MANAGE_RECORDINGS of the room, any.
func (s *Service) hideRemark(w http.ResponseWriter, r *http.Request) error {
	return s.setHidden(w, r, true)
}

// unhideRemark: DELETE /api/conversations/{id}/remarks/{rid}/hide — the same people and the
// workspace owner.
func (s *Service) unhideRemark(w http.ResponseWriter, r *http.Request) error {
	return s.setHidden(w, r, false)
}

func (s *Service) setHidden(w http.ResponseWriter, r *http.Request, hide bool) error {
	ctx := r.Context()
	x, err := s.remarkOf(r)
	if err != nil {
		return err
	}
	changed := false
	if err := s.db.TxRaw(ctx, func(q *sqlc.Queries, tx pgx.Tx) error {
		// The remark's row first, the conversation's after: the order of deleteAudio.
		var a args
		b := x.v.Bind(a.add)
		var started time.Time
		var author *uuid.UUID
		var hidden bool
		err := tx.QueryRow(ctx, "SELECT p.started_at, p.author_user_id, NOT "+Shown("p")+" FROM crr_phrases p WHERE p.id = "+a.add(x.remark)+
			" AND p.conversation_id = "+a.add(x.conv.ID)+" AND "+Spoken("p")+" AND ("+a.add(x.manage)+"::boolean OR "+b.Remark("p")+") FOR UPDATE OF p", a.vals...).
			Scan(&started, &author, &hidden)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.NotFound("remark")
		}
		if err != nil {
			return err
		}
		if own := author != nil && *author == x.actor; !own && !x.manage && (hide || !x.owner) {
			return httpx.Forbidden("hiding a remark needs to be its author or MANAGE_RECORDINGS")
		}
		if hidden == hide {
			return nil
		}
		changed = true
		return s.applyHidden(ctx, q, x, started, hide)
	}); err != nil {
		return err
	}
	if changed {
		s.notifyRemarks(ctx, x.conv.ID)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// applyHidden hides the remark (its row is locked) or brings it back, rebuilds what was made of
// the conversation's text and journals it, all in the transaction of q.
func (s *Service) applyHidden(ctx context.Context, q *sqlc.Queries, x remarkRequest, started time.Time, hide bool) error {
	// The assembly and the chunk pass hold this lock while they read the remarks: they see the
	// change or are made again.
	c, err := q.CrrLockConversation(ctx, x.conv.ID)
	if db.IsNotFound(err) {
		return httpx.NotFound("conversation") // deleted meanwhile
	}
	if err != nil {
		return err
	}
	kind := KindRemarkUnhide
	if hide {
		kind = KindRemarkHide
		_, err = q.CrrHideRemark(ctx, sqlc.CrrHideRemarkParams{Actor: x.actor, ID: x.remark, StartedAt: started})
	} else {
		_, err = q.CrrUnhideRemark(ctx, sqlc.CrrUnhideRemarkParams{ID: x.remark, StartedAt: started})
	}
	if err != nil {
		return err
	}
	// Now, not at the next chunk pass: it runs only while RAG is on in the workspace.
	if err := q.CrrDeleteChunksOver(ctx, sqlc.CrrDeleteChunksOverParams{ConversationID: c.ID, StartedAt: started, ID: x.remark}); err != nil {
		return err
	}
	phrases, err := q.CrrConversationPhrases(ctx, c.ID)
	if err != nil {
		return err
	}
	a, err := s.render(ctx, q, c.WorkspaceID, phrases)
	if err != nil {
		return err
	}
	if err := q.CrrRemarksChanged(ctx, sqlc.CrrRemarksChangedParams{TranscriptText: a.text, Summarize: s.summarized(a),
		DelaySeconds: summaryEditDelay.Seconds(), ID: c.ID}); err != nil {
		return err
	}
	return x.journal(ctx, q, kind)
}

// revealRemark: GET /api/conversations/{id}/remarks/{rid}/hidden (GetHiddenRemarkResponse) — the
// text of a hidden remark for the workspace owner, where they read it; 404 for anyone else and
// for a remark that is not hidden. The only way a hidden text leaves the server: no text without
// the journal entry (one commit), and never the audio.
func (s *Service) revealRemark(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	x, err := s.remarkOf(r)
	if err != nil {
		return err
	}
	if !x.owner {
		return httpx.NotFound("remark")
	}
	var rm Remark
	if err := s.db.TxRaw(ctx, func(q *sqlc.Queries, tx pgx.Tx) error {
		var a args
		b := x.v.Bind(a.add)
		rows, err := tx.Query(ctx, "SELECT "+remarkColumns("p.text")+" FROM crr_phrases p JOIN crr_conversations c ON c.id = p.conversation_id WHERE p.id = "+a.add(x.remark)+
			" AND p.conversation_id = "+a.add(x.conv.ID)+" AND c.deleted_at IS NULL AND NOT "+Shown("p")+" AND "+b.Remark("p"), a.vals...)
		if err != nil {
			return err
		}
		if rm, err = pgx.CollectExactlyOneRow(rows, ScanRemark); errors.Is(err, pgx.ErrNoRows) {
			return httpx.NotFound("remark")
		} else if err != nil {
			return err
		}
		return x.journal(ctx, q, KindRemarkReveal)
	}); err != nil {
		return err
	}
	shown, err := RemarkProtos(ctx, s.db.Q, x.conv.WorkspaceID, []Remark{rm})
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, &v1.GetHiddenRemarkResponse{Remark: shown[0]})
	return nil
}
