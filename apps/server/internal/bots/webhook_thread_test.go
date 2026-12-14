package bots

import (
	"testing"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// ADR-0192 §7: a reply in a thread reaches a bot by webhook only as an addressee — never its own,
// never with notify_user_ids, a command only for the bot it addresses.
func TestThreadFor(t *testing.T) {
	bot, other, author := uuid.New(), uuid.New(), uuid.New()
	msg := &v1.Message{Id: uuid.NewString(), RoomId: uuid.NewString(), AuthorId: author.String(), ThreadRootId: uuid.NewString(),
		Command: &v1.MessageCommand{BotUserId: bot.String(), Name: "deploy"}}
	ev := &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadMessageCreate{ThreadMessageCreate: &v1.ThreadMessageCreate{
		Message: msg, NotifyUserIds: []string{bot.String(), other.String()}}}}
	room, actor, notify, ok := threadDeliverable(ev)
	if !ok || room.String() != msg.GetRoomId() || actor != author || len(notify) != 2 {
		t.Fatalf("threadDeliverable: %v %v %v %v", room, actor, notify, ok)
	}
	out := threadFor(ev, actor, notify, bot)
	c := out.GetThreadMessageCreate()
	if c == nil || !c.GetSubscribed() || len(c.GetNotifyUserIds()) != 0 || c.GetMessage().GetCommand().GetName() != "deploy" {
		t.Fatalf("the commanded bot: %v", out)
	}
	o := threadFor(ev, actor, notify, other).GetThreadMessageCreate()
	if o == nil || len(o.GetNotifyUserIds()) != 0 || o.GetMessage().GetCommand() != nil {
		t.Fatalf("another addressee: %v", o)
	}
	if msg.GetCommand() == nil || len(ev.GetThreadMessageCreate().GetNotifyUserIds()) != 2 {
		t.Fatal("threadFor changed the event")
	}
	if threadFor(ev, actor, notify, uuid.New()) != nil {
		t.Fatal("a bot that is no addressee got the reply")
	}
	if threadFor(ev, actor, append(notify, author.String()), author) != nil {
		t.Fatal("a bot got its own reply")
	}
	del := &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadMessageDelete{ThreadMessageDelete: &v1.ThreadMessageDelete{
		RoomId: msg.GetRoomId(), RootId: msg.GetThreadRootId(), MessageId: msg.GetId(), NotifyUserIds: []string{bot.String()}}}}
	_, _, n, _ := threadDeliverable(del)
	if d := threadFor(del, uuid.Nil, n, bot).GetThreadMessageDelete(); d == nil || d.GetNotifyUserIds() != nil || !d.GetSubscribed() {
		t.Fatalf("deletion for an addressee: %v", d)
	}
	// The room path never takes thread events: a THREAD_MESSAGE_* is no room event.
	if _, _, ok := deliverable(ev); ok {
		t.Fatal("THREAD_MESSAGE_CREATE delivered as a room event")
	}
	if workspaceView(uuid.New(), ev) == nil {
		t.Fatal("THREAD_MESSAGE_CREATE is not delivered by webhook at all")
	}
}
