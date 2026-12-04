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
// people (audience, stripped there), never to guests or bots; a client that shows the
// conversation asks GET /api/conversations/{id} — the visibility rule decides what it reads.

// Notify publishes ROOM_CONVERSATION for conversations after their change was committed.
// Best-effort, like every event (the client also reloads on open).
func (s *Service) Notify(ctx context.Context, ids ...uuid.UUID) {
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
		s.publish(ctx, c, false)
	}
}

// NotifyDeleted publishes ROOM_CONVERSATION {deleted} for a conversation already gone (its row
// as it was).
func (s *Service) NotifyDeleted(ctx context.Context, c sqlc.CrrConversation) {
	if s.Events == nil {
		return
	}
	ctx, done := events.Detached(ctx, notifyTimeout)
	defer done()
	s.publish(ctx, c, true)
}

// audienceOf: the people of a conversation; a deleted one's presence is gone with it, its
// participant_ids (authors and those present) stand for it.
func (s *Service) audienceOf(ctx context.Context, c sqlc.CrrConversation, deleted bool) []string {
	people := c.ParticipantIds
	if !deleted {
		if ids, err := s.db.Q.CrrConversationAudience(ctx, c.ID); err == nil {
			people = append(append([]uuid.UUID(nil), people...), ids...)
		}
	}
	seen := make(map[uuid.UUID]bool, len(people))
	out := make([]string, 0, len(people))
	for _, u := range people {
		if !seen[u] {
			seen[u] = true
			out = append(out, u.String())
		}
	}
	return out
}

func (s *Service) publish(ctx context.Context, c sqlc.CrrConversation, deleted bool) {
	conv := &v1.Conversation{Id: c.ID.String(), WorkspaceId: c.WorkspaceID.String(), RoomId: c.RoomID.String(),
		StartedAt: timestamppb.New(c.StartedAt), SpeechMs: c.SpeechMs, Status: StatusOf(c.Status),
		Access: v1.ConversationAccess_CONVERSATION_ACCESS_TIMES, AudioDeleted: c.AudioDeletedAt != nil, Deleted: deleted}
	if c.EndedAt != nil && c.Status != "open" {
		conv.EndedAt = timestamppb.New(*c.EndedAt)
	}
	s.Events.Workspace(ctx, c.WorkspaceID, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomConversation{RoomConversation: &v1.RoomConversation{
		WorkspaceId: c.WorkspaceID.String(), RoomId: c.RoomID.String(), Conversation: conv, Audience: s.audienceOf(ctx, c, deleted),
	}}})
}
