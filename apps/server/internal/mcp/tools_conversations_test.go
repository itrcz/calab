package mcp

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// conversations_search (ADR-0186 step 4): the arguments become the REST request (names resolved
// in one workspace, a date `to` is the whole day), the answer is remarks with the conversation id;
// the route's refusals carry what to do.
func TestConversationsSearch(t *testing.T) {
	const ws, room, bob, conv = "ws-1", "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"
	start := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	status := 200
	var reason string
	f := &fakeAPI{}
	f.reply = func(r *http.Request) (int, proto.Message) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/me":
			return 200, &v1.GetMeResponse{Me: &v1.Me{User: &v1.User{Id: "me-1"}}}
		case "GET /api/workspaces":
			return 200, &v1.ListWorkspacesResponse{Workspaces: []*v1.Workspace{{Id: ws}}}
		case "GET /api/workspaces/" + ws + "/rooms":
			return 200, &v1.ListRoomsResponse{Rooms: []*v1.Room{{Id: room, Name: "Планёрка", Type: v1.RoomType_ROOM_TYPE_VOICE}}}
		case "GET /api/workspaces/" + ws + "/members":
			return 200, &v1.ListMembersResponse{Members: []*v1.WorkspaceMember{{User: &v1.User{Id: bob, DisplayName: "Bob"}}}}
		case "POST /api/conversations/search":
			if status != 200 {
				return status, &v1.ApiError{Message: "no", Reason: proto.String(reason)}
			}
			return 200, &v1.SearchConversationsResponse{Hits: []*v1.ConversationSearchHit{{
				Conversation: &v1.Conversation{Id: conv, WorkspaceId: ws, RoomId: room, StartedAt: timestamppb.New(start), EndedAt: timestamppb.New(start.Add(time.Hour)),
					Access: v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL},
				Remarks: []*v1.ConversationRemark{{Id: "r1", Name: "Bob", StartedAt: timestamppb.New(start.Add(time.Minute)), Text: "релиз в пятницу"}},
				Score:   0.5,
			}}}
		}
		t.Fatalf("unexpected %s %s", r.Method, r.URL.Path)
		return 0, nil
	}
	h := New("test")
	h.API = f

	if text, isErr := call(t, h, "conversations_search", `{}`); !isErr || !strings.Contains(text, "query") {
		t.Fatalf("no query: %s", text)
	}
	text, isErr := call(t, h, "conversations_search", `{"query":"релиз","room":"планёрка","people":["Bob"],"from":"2026-12-01","to":"2026-12-02","limit":50}`)
	if isErr {
		t.Fatalf("search: %s", text)
	}
	var req v1.SearchConversationsRequest
	for i, r := range f.calls {
		if r.Method == http.MethodPost {
			if err := protojson.Unmarshal([]byte(f.body[i]), &req); err != nil {
				t.Fatal(err)
			}
		}
	}
	if req.GetQuery() != "релиз" || req.GetRoomId() != room || len(req.GetPeople()) != 1 || req.GetPeople()[0] != bob || req.GetLimit() != 20 || req.GetWorkspaceId() != "" ||
		!req.GetFrom().AsTime().Equal(start.Add(-10*time.Hour)) || !req.GetTo().AsTime().Equal(time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("request: %v", &req)
	}
	var out struct {
		TZ   string
		Hits []struct {
			Conversation, Room, When string
			Partial                  bool
			Remarks                  []struct{ At, Who, Text string }
		}
	}
	_ = json.Unmarshal([]byte(text), &out)
	if out.TZ != "UTC" || len(out.Hits) != 1 || out.Hits[0].Conversation != conv || out.Hits[0].Room != "Планёрка" || !out.Hits[0].Partial ||
		out.Hits[0].When != "2026-12-01 10:00–11:00" || len(out.Hits[0].Remarks) != 1 || out.Hits[0].Remarks[0].At != "2026-12-01 10:01:00" || strings.Contains(text, "score") {
		t.Fatalf("answer: %s", text)
	}

	for _, c := range []struct {
		status       int
		reason, want string
	}{
		{403, "CONVERSATIONS_NOT_GRANTED", "only they can"},
		{403, "ON_BEHALF_ROUTE", "list a room with conversations"},
		{404, "", "not enabled"},
	} {
		status, reason = c.status, c.reason
		if text, isErr := call(t, h, "conversations_search", `{"query":"релиз"}`); !isErr || !strings.Contains(text, c.want) {
			t.Errorf("%d %s: %s", c.status, c.reason, text)
		}
	}
}
