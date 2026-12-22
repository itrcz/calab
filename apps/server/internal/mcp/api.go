package mcp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
)

// innerRoutes are the route patterns the tools call (api.call): an MCP connection's token
// (ADR-0158) reaches these and the endpoint, nothing else (auth.Service.MCPInnerRoutes). A new
// tool that calls another route adds it here; the OAuth integration test runs every tool.
var innerRoutes = []string{
	"DELETE /api/events/{id}",
	"DELETE /api/messages/{id}/reactions/{emoji}",
	"DELETE /api/tasks/{id}/relations",
	"GET /api/boards/{id}",
	"GET /api/boards/{id}/projects", // project (ADR-0175)
	"GET /api/conversations/{id}",   // conversation (ADR-0181 addendum): the archive, with the person's grant
	"GET /api/disk/items/{id}",      // open_link (CBF-196): a Disk file or folder
	"GET /api/dms",
	"GET /api/events/{id}",
	"GET /api/events/{id}/comments",
	"GET /api/files/{id}",
	"GET /api/files/{id}/thumbnail",
	"GET /api/me",
	"GET /api/me/mentions",
	"GET /api/me/task-notices", // inbox: task notices (ADR-0176)
	"GET /api/me/tasks",
	"GET /api/rooms/{id}",
	"GET /api/rooms/{id}/conversations", // conversations: a room's list (ADR-0181 addendum)
	"GET /api/rooms/{id}/messages",
	"GET /api/rooms/{id}/messages/{messageId}",
	"GET /api/search",
	"GET /api/t/{key}",
	"GET /api/tasks/{id}",
	"GET /api/wiki/pages/{id}/content", // open_link: a wiki page
	"GET /api/wiki/pages/{id}",         // wiki_page: update / trash / restore
	"PATCH /api/wiki/pages/{id}",       // wiki_page: title, icon, move
	"POST /api/wiki/pages/{id}/trash",  // wiki_page (CBF-276)
	"POST /api/wiki/pages/{id}/restore",
	"PUT /api/wiki/pages/{id}/content", // wiki_page: the content as Markdown
	"GET /api/workspaces",
	"GET /api/workspaces/{id}/boards",
	"GET /api/workspaces/{id}/disk/items", // open_link: a folder's contents
	"GET /api/workspaces/{id}/events",
	"GET /api/workspaces/{id}/freebusy",
	"GET /api/workspaces/{id}/members",
	"GET /api/workspaces/{id}/members/{userId}",
	"GET /api/workspaces/{id}/roles",
	"GET /api/workspaces/{id}/rooms",
	"GET /api/workspaces/{id}/tasks/search",
	"GET /api/workspaces/{id}/wiki/pages", // open_link: a page's children
	"PATCH /api/boards/{id}/projects/{sid}",
	"PATCH /api/checklist-items/{id}",
	"PATCH /api/events/{id}",
	"PATCH /api/messages/{id}",
	"PATCH /api/tasks/{id}",
	"POST /api/boards/{id}/files", // upload_attachment (links.go): a task's board
	"POST /api/boards/{id}/projects",
	"POST /api/boards/{id}/tasks",
	"POST /api/checklists/{id}/items",
	"POST /api/conversations/search", // conversations_search (ADR-0186 step 4): with the person's grant
	"POST /api/dms",
	"POST /api/dms/{id}/files", // upload_attachment: a DM
	"POST /api/events/{id}/comments",
	"POST /api/me/inbox/read", // inbox read= (ADR-0176)
	"POST /api/rooms/{id}/messages",
	"POST /api/tasks/{id}/approval",
	"POST /api/tasks/{id}/checklists",
	"POST /api/tasks/{id}/convert-to-project",
	"POST /api/workspaces/{id}/events",
	"POST /api/workspaces/{id}/files",      // upload_attachment: a room of a workspace
	"POST /api/workspaces/{id}/wiki/pages", // wiki_page: create (CBF-276)
	"POST /api/workspaces/{id}/freebusy/suggest",
	"POST /api/workspaces/{id}/smart-tasks", // create_smart_task (CBF-340)
	"PUT /api/messages/{id}/reactions/{emoji}",
	"PUT /api/tasks/{id}/assignees",
	"PUT /api/tasks/{id}/relations",
}

// InnerRoutes returns the set of innerRoutes.
func InnerRoutes() map[string]bool {
	m := make(map[string]bool, len(innerRoutes))
	for _, r := range innerRoutes {
		m[r] = true
	}
	return m
}

// maxAnswer caps one REST answer read by a tool (a page of history with attachments fits).
const maxAnswer = 8 << 20

// api calls REST routes of the server in process as the MCP caller: the same Authorization
// header goes through the whole handler chain (auth.Require, the bot route table, rate limits,
// the identity gate, the handler's own permission checks).
type api struct {
	h     http.Handler
	outer *http.Request
	m     *Handler // signed file URLs (links.go)
}

// apiError is a REST refusal as the model reads it.
type apiError struct {
	status int
	e      *v1.ApiError
}

func (a *apiError) Error() string {
	code := strings.TrimPrefix(a.e.GetCode().String(), "ERROR_CODE_")
	msg := fmt.Sprintf("%d %s: %s", a.status, code, a.e.GetMessage())
	if r := a.e.GetReason(); r != "" {
		msg += " (" + r + ")"
	}
	if f := a.e.GetField(); f != "" {
		msg += " [field " + f + "]"
	}
	return msg
}

var (
	marshal   = protojson.MarshalOptions{}
	unmarshal = protojson.UnmarshalOptions{DiscardUnknown: true}
)

// call performs method path?query with body (nil = none) and decodes the answer into out
// (nil = ignore). A status >= 400 is an *apiError.
func (a *api) call(ctx context.Context, method, path string, query url.Values, body, out proto.Message) error {
	var rd io.Reader = http.NoBody
	if body != nil {
		b, err := marshal.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	rec, err := a.do(ctx, method, path, query, rd, nil, maxAnswer)
	if err != nil {
		return err
	}
	if out != nil && rec.buf.Len() > 0 {
		if err := unmarshal.Unmarshal(rec.buf.Bytes(), out); err != nil {
			return fmt.Errorf("decode %s %s: %w", method, path, err)
		}
	}
	return nil
}

// fetch GETs a raw answer (a file's bytes) of at most limit bytes; header adds request headers
// (Range). It returns the body and the answer's Content-Type.
func (a *api) fetch(ctx context.Context, path string, query url.Values, header http.Header, limit int) ([]byte, string, error) {
	rec, err := a.do(ctx, http.MethodGet, path, query, http.NoBody, header, limit)
	if err != nil {
		return nil, "", err
	}
	return rec.buf.Bytes(), rec.header.Get("Content-Type"), nil
}

// do performs one in-process call; the answer is capped at limit bytes. A status >= 400 is an
// *apiError.
func (a *api) do(ctx context.Context, method, path string, query url.Values, rd io.Reader, header http.Header, limit int) (*recorder, error) {
	if a.h == nil {
		return nil, errors.New("MCP endpoint is not wired")
	}
	u := path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	// A fresh context, cancelled with the MCP request: none of the outer request's values (its
	// identity, mutation boundary, publish budget) leak into the inner one, which the chain
	// builds itself like for any REST call.
	// The one value it carries is the channel (ADR-0156): what the call writes is marked «via MCP».
	inner, cancel := context.WithCancel(auth.WithChannel(context.Background(), auth.ChannelMCP))
	defer cancel()
	stop := context.AfterFunc(ctx, cancel)
	defer stop()
	req, err := http.NewRequestWithContext(inner, method, u, rd)
	if err != nil {
		return nil, err
	}
	// Only what identifies the caller: the token, Calab-On-Behalf (ADR-0156: the inner call is
	// checked on behalf again, route by route) and the client address headers (the chain
	// recomputes the client IP from RemoteAddr and the trusted proxies).
	for _, k := range []string{"Authorization", auth.OnBehalfHeader, "X-Forwarded-For", "X-Real-Ip", "User-Agent", "Accept-Language"} {
		if v := a.outer.Header.Values(k); len(v) > 0 {
			req.Header[k] = v
		}
	}
	for k, v := range header {
		req.Header[k] = v
	}
	req.RemoteAddr, req.Host = a.outer.RemoteAddr, a.outer.Host
	if rd != http.NoBody {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := &recorder{header: http.Header{}, limit: limit}
	a.h.ServeHTTP(rec, req)
	if st := rec.code(); st >= 400 {
		var e v1.ApiError
		if err := unmarshal.Unmarshal(rec.buf.Bytes(), &e); err != nil || e.GetMessage() == "" {
			e.Message = http.StatusText(st)
		}
		return nil, &apiError{status: st, e: &e}
	}
	if rec.overflow {
		return nil, errAnswerTooLarge
	}
	return rec, nil
}

// errAnswerTooLarge: the answer did not fit the call's limit.
var errAnswerTooLarge = errors.New("answer too large")

// recorder is the in-process response of a tool's REST call.
type recorder struct {
	header   http.Header
	status   int
	buf      bytes.Buffer
	limit    int
	overflow bool
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(code int) {
	if r.status == 0 {
		r.status = code
	}
}

func (r *recorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	if r.buf.Len()+len(b) > r.limit {
		r.overflow = true
		return 0, errors.New("mcp: answer too large")
	}
	return r.buf.Write(b)
}

func (r *recorder) code() int {
	if r.status == 0 {
		return http.StatusOK
	}
	return r.status
}

// seg escapes one path segment.
func seg(s string) string { return url.PathEscape(strings.TrimSpace(s)) }
