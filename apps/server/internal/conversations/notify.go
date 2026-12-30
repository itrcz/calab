package conversations

import (
	"context"
	"log/slog"

	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/events"
)

// ROOM_CONVERSATION (ADR-0181 §11): a conversation was opened, closed, finished, lost its audio
// or was deleted. The event carries the times and the status only (access TIMES): the gateway
// delivers it to VIEW_CONVERSATIONS and MANAGE_RECORDINGS of the room and to the conversation's
// people, never to guests or bots; a client that shows the conversation asks
// GET /api/conversations/{id} — the visibility rule decides what it reads. Of the people, one who
// heard every remark (audience) gets the status; one who heard a part (partial_audience) only a
// person's deletion of it or of its audio, without the status: its opening, closing and summary
// would tell them when it went on without them (ADR-0181 §6.4). Who heard nothing, nothing.
// remarks_changed (ADR-0200 §7): a remark was hidden or brought back — a person's change too, so
// the people of a deletion; neither the remark nor its text is in the event.

// Notify publishes ROOM_CONVERSATION for conversations after the pipeline changed them (opened,
// closed, summarized). Best-effort, like every event (the client also reloads on open).
func (s *Service) Notify(ctx context.Context, ids ...uuid.UUID) { s.notify(ctx, false, false, ids) }

// NotifyByPerson is Notify for a person's change (the audio deleted by hand): it reaches the
// partial participants too.
func (s *Service) NotifyByPerson(ctx context.Context, ids ...uuid.UUID) {
	s.notify(ctx, true, false, ids)
}

// notifyRemarks is NotifyByPerson with remarks_changed: a remark of the conversation was hidden or
// brought back.
func (s *Service) notifyRemarks(ctx context.Context, id uuid.UUID) {
	s.notify(ctx, true, true, []uuid.UUID{id})
}

func (s *Service) notify(ctx context.Context, byPerson, remarks bool, ids []uuid.UUID) {
	if s.Events == nil || len(ids) == 0 {
		return
	}
	ctx, done := events.Detached(ctx, notifyTimeout)
	defer done()
	rows, err := s.db.Q.CrrConversationsByIDs(ctx, ids)
	if err != nil {
		slog.WarnContext(ctx, "crr: conversation event", "err", err)
		return
	}
	for _, c := range rows {
		if c.DeletedAt != nil {
			continue
		}
		full, partial, err := s.hearers(ctx, c.ID)
		if err != nil {
			// The bit holders still learn of it; the people reload on open.
			slog.WarnContext(ctx, "crr: conversation event audience", "conversation", c.ID, "err", err)
		}
		if !byPerson {
			partial = nil
		}
		s.publish(ctx, c, false, remarks, full, partial)
	}
}

// NotifyDeleted publishes ROOM_CONVERSATION {deleted} for a conversation a person deleted (its
// row as it was). people: those who heard any of it (hearers, asked before the deletion — its
// presence and remarks go with it), all without the status — a deletion needs none. Not its
// participant_ids: who was in the voice and heard nothing never saw it.
func (s *Service) NotifyDeleted(ctx context.Context, c sqlc.CrrConversation, people []uuid.UUID) {
	if s.Events == nil {
		return
	}
	ctx, done := events.Detached(ctx, notifyTimeout)
	defer done()
	s.publish(ctx, c, true, false, nil, people)
}

// hearers splits the people of conversation id by what they heard: every remark (full) or a part
// (partial); who heard nothing is in neither.
func (s *Service) hearers(ctx context.Context, id uuid.UUID) (full, partial []uuid.UUID, err error) {
	rows, err := s.db.Q.CrrConversationHearers(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		if r.HeardAll {
			full = append(full, r.UserID)
		} else {
			partial = append(partial, r.UserID)
		}
	}
	return full, partial, nil
}

// publish sends the event; remarks: remarks_changed; full and partial: the people's audience and
// partial_audience.
func (s *Service) publish(ctx context.Context, c sqlc.CrrConversation, deleted, remarks bool, full, partial []uuid.UUID) {
	conv := &v1.Conversation{Id: c.ID.String(), WorkspaceId: c.WorkspaceID.String(), RoomId: c.RoomID.String(),
		StartedAt: timestamppb.New(c.StartedAt), SpeechMs: c.SpeechMs, Status: StatusOf(c.Status),
		Access: v1.ConversationAccess_CONVERSATION_ACCESS_TIMES, AudioDeleted: c.AudioDeletedAt != nil, Deleted: deleted}
	if c.EndedAt != nil && c.Status != "open" {
		conv.EndedAt = timestamppb.New(*c.EndedAt)
	}
	s.Events.Workspace(ctx, c.WorkspaceID, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomConversation{RoomConversation: &v1.RoomConversation{
		WorkspaceId: c.WorkspaceID.String(), RoomId: c.RoomID.String(), Conversation: conv,
		Audience: ids(unique(full)), PartialAudience: ids(unique(partial)), RemarksChanged: remarks,
	}}})
}

func unique(us []uuid.UUID) []uuid.UUID {
	seen := make(map[uuid.UUID]bool, len(us))
	out := make([]uuid.UUID, 0, len(us))
	for _, u := range us {
		if !seen[u] {
			seen[u] = true
			out = append(out, u)
		}
	}
	return out
}
