//go:build integration

package app_test

import (
	"encoding/json"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// The project tool through a person's MCP connection (OAuth). The inner routes are an
// allowlist, so every action is run here: a route missing from it answers 403 MCP_TOKEN.
func TestMCPProjectsOAuth(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	board := createBoard(t, o, ws.GetId(), &v1.CreateBoardRequest{Name: "Pr", Key: "MPR", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	parent := createTask(t, o, board.GetId(), &v1.CreateTaskRequest{Title: "Old project"}, 201)
	createTask(t, o, board.GetId(), &v1.CreateTaskRequest{Title: "Subtask", ParentId: parent.GetId()}, 201)

	cid := mcpRegister(t, mcpTestRedirect)
	f := mcpAuthorize(t, cid)
	access, _ := mcpExchange(t, f, codeOf(t, f.consent(t, o.token, f.cookie, true, 200)))

	text := mcpToolText(t, access, "project", map[string]any{"action": "create", "board": board.GetId(), "name": "Infra"})
	var p struct{ ID string }
	_ = json.Unmarshal([]byte(text), &p)
	if p.ID == "" {
		t.Fatalf("create: %s", text)
	}
	if text = mcpToolText(t, access, "project", map[string]any{"action": "update", "board": board.GetId(), "project": "Infra", "status": "in_progress"}); !strings.Contains(text, "in_progress") {
		t.Fatalf("update: %s", text)
	}
	if text = mcpToolText(t, access, "project", map[string]any{"board": board.GetId()}); !strings.Contains(text, p.ID) {
		t.Fatalf("list: %s", text)
	}
	if text = mcpToolText(t, access, "project", map[string]any{"action": "convert", "task": parent.GetKey()}); !strings.Contains(text, `"moved":1`) {
		t.Fatalf("convert: %s", text)
	}
}
