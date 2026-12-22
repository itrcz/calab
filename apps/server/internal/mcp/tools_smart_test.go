package mcp

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
)

// mcpPerson is a person's MCP connection (OAuth, ADR-0158).
var mcpPerson = auth.Identity{UserID: uuid.New(), MCP: true}

func callAs(t *testing.T, h http.Handler, id auth.Identity, name, args string) (string, bool) {
	t.Helper()
	st, out := post(t, h, &id, `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"`+name+`","arguments":`+args+`}}`)
	if st != 200 || out["error"] != nil {
		t.Fatalf("tools/call %s: %d %v", name, st, out)
	}
	res := out["result"].(map[string]any)
	isErr, _ := res["isError"].(bool)
	return res["content"].([]any)[0].(map[string]any)["text"].(string), isErr
}

// create_smart_task (CBF-340): one call of the app's smart-task route as the person; the answer
// names the key, the links, the board, the title, the status and the real priority; a refusal or
// an error of the route is a tool error that says nothing was created; a bot is refused before
// any REST call.
func TestCreateSmartTask(t *testing.T) {
	f := newTaskFixture()
	var sent []*v1.CreateSmartTaskRequest
	answer := func(*v1.CreateSmartTaskRequest) (int, proto.Message) { return 0, nil }
	h := New("test")
	h.Origins = []string{"https://app.example.com"}
	h.API = f.api(t, func(r *http.Request, body string) (int, proto.Message, bool) {
		if r.Method+" "+r.URL.Path != "POST /api/workspaces/"+f.ws+"/smart-tasks" {
			return 0, nil, false
		}
		var req v1.CreateSmartTaskRequest
		if err := protojson.Unmarshal([]byte(body), &req); err != nil {
			t.Fatal(err)
		}
		sent = append(sent, &req)
		st, m := answer(&req)
		return st, m, true
	})
	task := proto.Clone(f.task).(*v1.Task)
	task.Title, task.Priority = "Сохранять выбранный микрофон", v1.TaskPriority_TASK_PRIORITY_MEDIUM

	// Success: the request as given, the answer as the model and the person read it.
	answer = func(*v1.CreateSmartTaskRequest) (int, proto.Message) {
		return 201, &v1.CreateSmartTaskResponse{Task: task, UsedInstruction: true}
	}
	text, isErr := callAs(t, h, mcpPerson, "create_smart_task", `{"workspace":"`+f.ws+`","text":"  микрофон пропадает  ","priority":"Medium","operation_id":" mic-001 "}`)
	var out map[string]any
	_ = json.Unmarshal([]byte(text), &out)
	if isErr || out["key"] != "DEV-7" || out["url"] != "https://app.example.com/t/DEV-7" || out["app_url"] != "calab://t/DEV-7" ||
		out["board"] != "Develop (DEV)" || out["status"] != "Todo" || out["priority"] != "medium" || out["title"] != task.GetTitle() ||
		out["workspace"] != f.ws || out["replayed"] != nil || out["used_instruction"] != true {
		t.Fatalf("created: %v %s", isErr, text)
	}
	if r := sent[0]; r.GetText() != "  микрофон пропадает  " || r.GetPriority() != v1.TaskPriority_TASK_PRIORITY_MEDIUM || r.GetOperationId() != "mic-001" {
		t.Fatalf("request: %v", r)
	}
	// Auto priority (default and explicit) leaves the choice to the board; a replay says so.
	answer = func(*v1.CreateSmartTaskRequest) (int, proto.Message) {
		return 200, &v1.CreateSmartTaskResponse{Task: task, Replayed: true}
	}
	for _, args := range []string{`{"workspace":"` + f.ws + `","text":"x"}`, `{"workspace":"` + f.ws + `","text":"x","priority":"auto"}`} {
		text, isErr = callAs(t, h, mcpPerson, "create_smart_task", args)
		if isErr || !strings.Contains(text, `"replayed":true`) || sent[len(sent)-1].GetPriority() != v1.TaskPriority_TASK_PRIORITY_NONE {
			t.Fatalf("auto: %v %s %v", isErr, text, sent[len(sent)-1])
		}
	}

	// A refusal: the reason and the duplicate's link, nothing created.
	answer = func(*v1.CreateSmartTaskRequest) (int, proto.Message) {
		return 200, &v1.CreateSmartTaskResponse{Refusal: &v1.SmartTaskRefusal{Reason: "Это дубль", DuplicateKey: "DEV-3"}}
	}
	text, isErr = callAs(t, h, mcpPerson, "create_smart_task", `{"workspace":"`+f.ws+`","text":"x"}`)
	if !isErr || !strings.Contains(text, "not created: Это дубль") || !strings.Contains(text, "https://app.example.com/t/DEV-3") || !strings.Contains(text, "new operation_id") {
		t.Fatalf("refusal: %v %s", isErr, text)
	}
	// Errors of the route keep their code and reason and say what to do; none falls back. «Still
	// running» and «its task is gone» do not claim that nothing was created.
	for reason, want := range map[string]string{
		"AI_NOT_READY": "not connected", "AI_PLAN_REQUIRED": "Business", "AI_FAILED": "same operation_id",
		"HUMANS_ONLY": "for people only", "OPERATION_CONFLICT": "OPERATION_CONFLICT",
		"OPERATION_RUNNING": "OPERATION_RUNNING", "OPERATION_TASK_GONE": "OPERATION_TASK_GONE",
	} {
		answer = func(*v1.CreateSmartTaskRequest) (int, proto.Message) {
			return 409, &v1.ApiError{Code: v1.ErrorCode_ERROR_CODE_CONFLICT, Message: "refused", Reason: proto.String(reason)}
		}
		text, isErr = callAs(t, h, mcpPerson, "create_smart_task", `{"workspace":"`+f.ws+`","text":"x"}`)
		nothing := !strings.HasPrefix(reason, "OPERATION_") || reason == "OPERATION_CONFLICT"
		if !isErr || !strings.Contains(text, want) || strings.Contains(text, "no task was created") != nothing {
			t.Fatalf("%s: %v %s", reason, isErr, text)
		}
	}
	answer = func(*v1.CreateSmartTaskRequest) (int, proto.Message) {
		return 429, &v1.ApiError{Code: v1.ErrorCode_ERROR_CODE_RATE_LIMITED, Message: "too many requests"}
	}
	if text, isErr = callAs(t, h, mcpPerson, "create_smart_task", `{"workspace":"`+f.ws+`","text":"x"}`); !isErr || !strings.Contains(text, "limit is spent") {
		t.Fatalf("rate limited: %v %s", isErr, text)
	}

	// Arguments are checked before the route; a bot (itself or on behalf) is refused before any call.
	n := len(sent)
	for args, want := range map[string]string{
		`{"text":"x"}`: "workspace is required",
		`{"workspace":"` + f.ws + `","text":"  "}`:                  "text is required",
		`{"workspace":"` + f.ws + `","text":"x","priority":"none"}`: "priority must be auto",
		`{"workspace":"` + f.ws + `","text":"x","priority":"asap"}`: "priority must be auto",
	} {
		if text, isErr = callAs(t, h, mcpPerson, "create_smart_task", args); !isErr || !strings.Contains(text, want) {
			t.Fatalf("%s: %v %s", args, isErr, text)
		}
	}
	for _, id := range []auth.Identity{botID, {UserID: uuid.New(), ViaBot: uuid.New()}} {
		if text, isErr = callAs(t, h, id, "create_smart_task", `{"workspace":"`+f.ws+`","text":"x"}`); !isErr || !strings.Contains(text, "not with a bot token") {
			t.Fatalf("bot: %v %s", isErr, text)
		}
	}
	if len(sent) != n {
		t.Fatalf("the route was called %d times more", len(sent)-n)
	}
}
