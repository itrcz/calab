package mcp

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
)

// create_smart_task (CBF-340): «Создать умную задачу» of the app for an agent. It is one call of
// POST /api/workspaces/{id}/smart-tasks — the same code the app's dialog uses: the boards where
// the person may create tasks (an agent never sees the boards «Только люди»), the board's
// instruction and duplicate search, the person's text kept, the AI's plan, limits and checks.
// The tool adds no rights and never falls back to an ordinary task: a refusal or an error is
// the answer. operation_id makes a retry safe (the route keeps one record per person,
// workspace and id): the same id returns the first task, never a second one.

// errSmartBot: bots (and bots on behalf) create tasks with create_task; the route refuses them too.
var errSmartBot = errors.New("create_smart_task works only through a person's own MCP connection (OAuth sign-in), not with a bot token: no task was created. A bot creates tasks with create_task")

// smartPriorities: "auto" (default) lets the board's instruction decide.
var smartPriorities = []string{"auto", "low", "medium", "high", "urgent"}

func createSmartTask(ctx context.Context, c *api, a args) (any, error) {
	if id, ok := auth.FromContext(ctx); ok && id.Machine() {
		return nil, errSmartBot
	}
	if err := errors.Join(need("workspace", a.Workspace), need("text", a.Text)); err != nil {
		return nil, err
	}
	ws, err := workspaceByRef(ctx, c, a.Workspace)
	if err != nil {
		return nil, err
	}
	req := &v1.CreateSmartTaskRequest{Text: a.Text, OperationId: strings.TrimSpace(a.OperationID)}
	switch p := strings.ToLower(strings.TrimSpace(a.Priority)); p {
	case "", "auto":
	default:
		pr, ok := priorities[p]
		if !ok || pr == v1.TaskPriority_TASK_PRIORITY_NONE {
			return nil, errors.New("priority must be " + strings.Join(smartPriorities, ", "))
		}
		req.Priority = pr
	}
	var res v1.CreateSmartTaskResponse
	if err := c.call(ctx, http.MethodPost, "/api/workspaces/"+seg(ws)+"/smart-tasks", nil, req, &res); err != nil {
		return nil, smartError(err)
	}
	t := res.GetTask()
	if t == nil {
		return nil, smartRefusal(c, res.GetRefusal())
	}
	// The task is saved: the answer never fails from here (a retry would only replay it).
	board, _ := loadBoard(ctx, c, t.GetBoardId())
	out := where(map[string]any{"id": t.GetId(), "key": t.GetKey(), "title": t.GetTitle(),
		"priority": enum(t.GetPriority().String(), "TASK_PRIORITY_")}, t, board)
	if board != nil {
		out["status"] = statusName(board, t.GetStatusId())
	} else {
		out["status"] = t.GetStatusId()
	}
	taskURLs(out, c, t.GetKey())
	if res.GetReplayed() {
		out["replayed"] = true // the task of an earlier call with this operation_id
	}
	if res.GetUsedInstruction() {
		out["used_instruction"] = true
	}
	return compact(out), nil
}

// smartRefusal is Calab's «not filed» as a tool error: the reason (what to add) and, for a
// duplicate, the task — one the caller sees (the route only names those).
func smartRefusal(c *api, ref *v1.SmartTaskRefusal) error {
	msg := "not created: " + strings.TrimSpace(ref.GetReason())
	if k := ref.GetDuplicateKey(); k != "" {
		link := "calab://t/" + k
		if o := c.m.origin(c.outer); o != "" {
			link = o + "/t/" + k
		}
		msg += " (duplicate of " + k + ": " + link + ")"
	}
	return errors.New(msg + ". No task was created; to file it anyway, change the text as the reason asks and call again with a new operation_id")
}

// smartHints say what an agent may do after a refusal of the route; no task was created by any.
var smartHints = map[string]string{
	"AI_NOT_READY":        "the workspace's AI is not connected or not checked (an admin sets it up in the workspace settings)",
	"AI_PLAN_REQUIRED":    "smart tasks need the workspace's Business plan",
	"AI_FAILED":           "the AI provider did not answer; call again with the same operation_id",
	"AI_BAD_ANSWER":       "the AI answer could not be used; call again with the same operation_id, or rephrase with a new one",
	"NO_BOARDS":           "there is no board in this workspace where you may create tasks",
	auth.ReasonHumansOnly: "the boards left are for people only",
	"BOT_NOT_ALLOWED":     "a bot creates tasks with create_task",
}

// smartError adds to a refusal of the route that no task was created and what to do next.
func smartError(err error) error {
	var ae *apiError
	if !errors.As(err, &ae) {
		return err
	}
	switch ae.e.GetReason() {
	case "OPERATION_RUNNING", "OPERATION_TASK_GONE": // the first call may have created / did create a task
		return err
	}
	hint := smartHints[ae.e.GetReason()]
	if hint == "" && ae.e.GetCode() == v1.ErrorCode_ERROR_CODE_RATE_LIMITED {
		hint = "the smart task limit is spent for now; call again later with the same operation_id"
	}
	msg := ae.Error() + ": no task was created"
	if hint != "" {
		msg += "; " + hint
	}
	return errors.New(msg)
}

// workspaceByRef is a workspace id, or the id of the caller's workspace with that exact name.
func workspaceByRef(ctx context.Context, c *api, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if _, err := uuid.Parse(ref); err == nil {
		return ref, nil
	}
	var r v1.ListWorkspacesResponse
	if err := c.call(ctx, http.MethodGet, "/api/workspaces", nil, nil, &r); err != nil {
		return "", err
	}
	var found, names []string
	for _, w := range r.GetWorkspaces() {
		if strings.EqualFold(strings.TrimSpace(w.GetName()), ref) {
			found = append(found, w.GetId())
		}
		names = append(names, w.GetName()+" ("+w.GetId()+")")
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return "", errors.New("no workspace " + strconv.Quote(ref) + "; yours: " + strings.Join(names, ", "))
	}
	return "", errors.New("several workspaces are named " + strconv.Quote(ref) + ": give its id (" + strings.Join(found, ", ") + ")")
}
