//go:build integration

package app_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/redisx"
)

// CBF-340: create_smart_task through a person's MCP connection — the app's smart task (the same
// route), idempotent by operation_id. The fake model (smartFakeAnswer) routes by «ROUTE=KEY».

// smartTool is one create_smart_task call with an MCP session's token, from its own client
// address (safe from goroutines); timeout 0 = none. err: the client gave up (no answer).
func smartTool(access string, args map[string]any, xff string, timeout time.Duration) (text string, isErr bool, err error) {
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "create_smart_task", "arguments": args}})
	if parts := strings.Split(access, "."); len(parts) == 3 { // the connection's request limit
		raw, _ := base64.RawURLEncoding.DecodeString(parts[1])
		var c struct {
			Sid string `json:"sid"`
		}
		_ = json.Unmarshal(raw, &c)
		_ = testRedis.Do(context.Background(), testRedis.B().Del().Key(redisx.Key("rl:bot:req:mcp:"+c.Sid)).Build()).Error()
	}
	req, _ := http.NewRequestWithContext(context.Background(), "POST", srv.URL+"/api/mcp", bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+access)
	req.Header.Set("X-Forwarded-For", xff)
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return "", false, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	var out struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || len(out.Result.Content) == 0 {
		return "", false, fmt.Errorf("answer %d: %s", resp.StatusCode, raw)
	}
	return out.Result.Content[0].Text, out.Result.IsError, nil
}

type smartAnswer struct {
	ID, Key, URL, Board, Title, Status, Priority, Workspace string
	Replayed                                                bool
}

func TestMCPSmartTask(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	resetLimits := func() {
		for _, k := range []string{"rl:smart-task:" + bob.id, "rl:smart-task-ws:" + wid} {
			_ = testRedis.Do(context.Background(), testRedis.B().Del().Key(redisx.Key(k)).Build()).Error()
		}
	}
	xff := 0
	access, _ := mcpConnect(t, bob)
	call := func(args map[string]any) (string, bool) {
		t.Helper()
		xff++
		text, isErr, err := smartTool(access, args, fmt.Sprintf("10.71.%d.%d", xff/250, xff%250+1), 0)
		if err != nil {
			t.Fatal(err)
		}
		return text, isErr
	}
	created := func(args map[string]any) smartAnswer {
		t.Helper()
		resetLimits()
		text, isErr := call(args)
		var a smartAnswer
		if isErr || json.Unmarshal([]byte(text), &a) != nil || a.Key == "" {
			t.Fatalf("create_smart_task %v: %v %s", args, isErr, text)
		}
		return a
	}
	refusedWith := func(args map[string]any, want ...string) string {
		t.Helper()
		resetLimits()
		text, isErr := call(args)
		if !isErr {
			t.Fatalf("%v: want a tool error, got %s", args, text)
		}
		for _, w := range want {
			if !strings.Contains(text, w) {
				t.Fatalf("%v: %q lacks %q", args, text, w)
			}
		}
		return text
	}

	// Boards: DEV public; INS public with an instruction; DUP public with the duplicate search;
	// PRV private, bob may create and see; SEC private, bob nothing; PPL «Только люди».
	dev := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Разработка", Key: "DEV"}, 201)
	ins := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Оформление", Key: "INS"}, 201)
	dup := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Дубли", Key: "DUP"}, 201)
	prv := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Приватная", Key: "PRV", IsPrivate: true}, 201)
	sec := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Секрет", Key: "SEC", IsPrivate: true}, 201)
	ppl := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Люди", Key: "PPL"}, 201)
	setBoardPerms(o, prv.GetId(), 200, creatorOv(o), userOv(bob.id, perm.ViewBoard|perm.CreateTasks, 0))
	on, instr := true, "Пиши как баг-репорт"
	o.must(200, "PATCH", "/api/boards/"+ins.GetId(), &v1.UpdateBoardRequest{AiInstruction: &instr}, nil)
	o.must(200, "PATCH", "/api/boards/"+dup.GetId(), &v1.UpdateBoardRequest{AiFindDuplicates: &on}, nil)
	patchBoard(t, o, ppl.GetId(), &v1.UpdateBoardRequest{HumansOnly: &on}, 200)
	all := []*v1.Board{dev, ins, dup, prv, sec, ppl}
	count := func() int {
		n := 0
		for _, b := range all {
			n += len(listTasks(t, o, b.GetId(), nil))
		}
		return n
	}
	withText := func(b *v1.Board, s string) int {
		n := 0
		for _, x := range listTasks(t, o, b.GetId(), nil) {
			if strings.Contains(x.GetDescription(), s) {
				n++
			}
		}
		return n
	}

	// M3: no plan, then no AI — a clear reason, never an ordinary task.
	refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=DEV x", "operation_id": "m3-plan"}, "AI_PLAN_REQUIRED", "no task was created")
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=DEV x", "operation_id": "m3-ai"}, "AI_NOT_READY", "not connected")
	key, gpt := aiFakeKey, v1.AiProvider_AI_PROVIDER_GPTUNNEL
	o.must(200, "PUT", "/api/workspaces/"+wid+"/ai", &v1.PutAiSettingsRequest{Provider: gpt, Model: "gpt-6-astra", ApiKey: &key}, nil)
	o.must(200, "POST", "/api/workspaces/"+wid+"/ai/check", &v1.CheckAiRequest{Provider: gpt, Model: "gpt-6-astra"}, nil)
	if n := count(); n != 0 {
		t.Fatalf("tasks after refusals: %d", n)
	}

	// M1: the example with an explicit priority; read shows the same; the author is bob via MCP.
	ex := "ROUTE=DEV В голосовой комнате при повторном входе пропадает выбранный микрофон. Сохранять выбор, пока устройство доступно."
	a := created(map[string]any{"workspace": wid, "text": ex, "priority": "medium", "operation_id": "mic-choice-test-001"})
	if !strings.HasPrefix(a.Key, "DEV-") || a.URL != "https://app.example.com/t/"+a.Key || a.Board != "Разработка (DEV)" || a.Title != "AI title" ||
		a.Priority != "medium" || a.Status == "" || a.Workspace != wid || a.Replayed {
		t.Fatalf("example: %+v", a)
	}
	var tr v1.TaskResponse
	o.must(200, "GET", "/api/tasks/"+a.ID, nil, &tr)
	if tt := tr.GetTask(); tt.GetKey() != a.Key || tt.GetTitle() != a.Title || tt.GetPriority() != v1.TaskPriority_TASK_PRIORITY_MEDIUM ||
		tt.GetDescription() != ex || tt.GetCreatedBy() != bob.id {
		t.Fatalf("read: %v", tt)
	}
	readText := mcpToolText(t, access, "read", map[string]any{"task": a.Key})
	if !strings.Contains(readText, `"priority":"medium"`) || !strings.Contains(readText, `"status":"`+a.Status+`"`) {
		t.Fatalf("read tool: %s", readText)
	}
	var page v1.TaskActivityPage
	o.must(200, "GET", "/api/tasks/"+a.ID+"/activity?limit=50", nil, &page)
	viaMCP := false
	for _, it := range page.GetItems() {
		if x := it.GetActivity(); x != nil && x.GetKind() == "created" {
			viaMCP = x.GetActorId() == bob.id && x.GetVia() == "mcp" && x.GetViaBotId() == ""
		}
	}
	if !viaMCP {
		t.Fatal("created: not bob via MCP")
	}
	// Another request without a priority, on a board with an instruction: the instruction decides
	// (the fake: high), the person's text is kept under the shaped description; explicit wins.
	b := created(map[string]any{"workspace": wid, "text": "ROUTE=INS кнопка «Выйти» не работает"})
	o.must(200, "GET", "/api/tasks/"+b.ID, nil, &tr)
	if b.Priority != "high" || b.Title != "Shaped everyone" || !strings.Contains(tr.GetTask().GetDescription(), "> ROUTE=INS кнопка «Выйти» не работает") {
		t.Fatalf("instruction: %+v %q", b, tr.GetTask().GetDescription())
	}
	if c := created(map[string]any{"workspace": wid, "text": "ROUTE=INS другое", "priority": "low"}); c.Priority != "low" {
		t.Fatalf("explicit priority over the instruction: %+v", c)
	}

	// M2: too little data, and a known duplicate (search on): the reason, the link, no card.
	before := count()
	refusedWith(map[string]any{"workspace": wid, "text": "REFUSE счёт", "operation_id": "m2-refuse"}, "not created: Не хватает данных", "new operation_id")
	first := created(map[string]any{"workspace": wid, "text": "ROUTE=DUP оригинал"})
	refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=DUP DUP=" + first.Key + " снова"}, "duplicate of "+first.Key, "https://app.example.com/t/"+first.Key)
	if n := count(); n != before+1 {
		t.Fatalf("tasks after refusals: %d, want %d", n, before+1)
	}

	// M3: the text's bounds (4000 characters pass, 4001 do not, empty never reaches the route).
	long := "ROUTE=DEV " + strings.Repeat("ж", 3990)
	if c := created(map[string]any{"workspace": wid, "text": long}); c.Key == "" {
		t.Fatal("4000 characters")
	}
	before = count()
	refusedWith(map[string]any{"workspace": wid, "text": long + "ж"}, "VALIDATION", "field text", "no task was created")
	refusedWith(map[string]any{"workspace": wid, "text": "  "}, "text is required")
	refusedWith(map[string]any{"workspace": wid, "text": "x", "operation_id": "bad id"}, "field operationId")
	// Spent limits: the route's own (10 at once per person) — a clear reason, no task.
	resetLimits()
	limited := false
	for i := 0; i < 12 && !limited; i++ {
		text, isErr := call(map[string]any{"workspace": wid, "text": "REFUSE limit"})
		limited = isErr && strings.Contains(text, "RATE_LIMITED") && strings.Contains(text, "limit is spent")
	}
	if !limited || count() != before {
		t.Fatalf("limit: %v, tasks %d → %d", limited, before, count())
	}

	// M4: the answer is lost after saving (search off): the same id returns the same key, one card.
	lost := map[string]any{"workspace": wid, "text": "ROUTE=DEV M4 потерянный ответ", "operation_id": "m4-lost"}
	k1 := created(lost)
	k2 := created(lost)
	if k2.Key != k1.Key || !k2.Replayed || k2.Title != k1.Title || withText(dev, "M4 потерянный ответ") != 1 {
		t.Fatalf("replay: %+v / %+v, %d tasks", k1, k2, withText(dev, "M4 потерянный ответ"))
	}
	// The same id with another request: a conflict, neither the first result nor a second task.
	refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=DEV M4 другой текст", "operation_id": "m4-lost"}, "OPERATION_CONFLICT", "new operation_id")
	refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=DEV M4 потерянный ответ", "priority": "high", "operation_id": "m4-lost"}, "OPERATION_CONFLICT")
	if withText(dev, "M4 другой текст") != 0 || withText(dev, "M4 потерянный ответ") != 1 {
		t.Fatal("a conflict created a task")
	}

	// M5: the AI fails before the task is saved — the id stays retryable, the retry files it.
	smartFakeFail.Store(1)
	failing := map[string]any{"workspace": wid, "text": "ROUTE=DEV FAILONCE M5", "operation_id": "m5-fail"}
	refusedWith(failing, "AI_FAILED", "same operation_id")
	r1 := created(failing)
	if r1.Replayed || withText(dev, "FAILONCE M5") != 1 || created(failing).Key != r1.Key {
		t.Fatalf("retry after an AI failure: %+v", r1)
	}
	// The client gives up while the model thinks (a timeout before the answer): the retry gets
	// «still running» or the task, never a second one.
	slow := map[string]any{"workspace": wid, "text": "ROUTE=DEV SLOW M5 таймаут", "operation_id": "m5-timeout"}
	resetLimits()
	if _, _, err := smartTool(access, slow, "10.72.0.1", 300*time.Millisecond); err == nil {
		t.Fatal("the client did not time out")
	}
	var got smartAnswer
	for deadline := time.Now().Add(15 * time.Second); got.Key == "" && time.Now().Before(deadline); {
		text, isErr, err := smartTool(access, slow, "10.72.0.2", 0)
		switch {
		case err != nil:
			t.Fatal(err)
		case isErr && strings.Contains(text, "OPERATION_RUNNING"):
			time.Sleep(300 * time.Millisecond)
		case isErr:
			t.Fatalf("retry after a timeout: %s", text)
		default:
			_ = json.Unmarshal([]byte(text), &got)
		}
	}
	if got.Key == "" || withText(dev, "SLOW M5 таймаут") != 1 {
		t.Fatalf("after the timeout: %+v, %d tasks", got, withText(dev, "SLOW M5 таймаут"))
	}
	mcpToolText(t, access, "read", map[string]any{"task": got.Key}) // readable after the retry
	// Two identical calls at once: one card; the other answer is «still running» or the same task.
	resetLimits()
	twin := map[string]any{"workspace": wid, "text": "ROUTE=DEV SLOW M5 двойной", "operation_id": "m5-twin"}
	var wg sync.WaitGroup
	texts, errs := make([]string, 2), make([]bool, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			text, isErr, err := smartTool(access, twin, fmt.Sprintf("10.73.0.%d", i+1), 0)
			if err != nil {
				text, isErr = err.Error(), true
			}
			texts[i], errs[i] = text, isErr
		}()
	}
	wg.Wait()
	keys := map[string]bool{}
	for i := range 2 {
		if errs[i] {
			if !strings.Contains(texts[i], "OPERATION_RUNNING") {
				t.Fatalf("twin %d: %s", i, texts[i])
			}
			continue
		}
		var x smartAnswer
		_ = json.Unmarshal([]byte(texts[i]), &x)
		keys[x.Key] = true
	}
	if len(keys) != 1 || withText(dev, "SLOW M5 двойной") != 1 {
		t.Fatalf("twins: %v, %d tasks", texts, withText(dev, "SLOW M5 двойной"))
	}
	if again := created(twin); !keys[again.Key] || !again.Replayed {
		t.Fatalf("twin retry: %+v", again)
	}

	// A stale attempt: while the model thinks, a later call takes the id over (as after the lease
	// ran out) — the stale attempt's task rolls back with its «done», so the two attempts never
	// make two cards; once the lease of the new holder runs out the id is claimed again.
	resetLimits()
	stale := map[string]any{"workspace": wid, "text": "ROUTE=DEV SLOW M5 перехват", "operation_id": "m5-stale"}
	staleAnswer := make(chan string, 1)
	go func() {
		text, isErr, err := smartTool(access, stale, "10.74.0.1", 0)
		if err != nil {
			text = err.Error()
		} else if !isErr {
			text = "created: " + text
		}
		staleAnswer <- text
	}()
	taken := false
	for deadline := time.Now().Add(smartSlowDelay); !taken && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		tag, err := testDB.Pool.Exec(context.Background(),
			`UPDATE smart_task_operations SET attempt = attempt + 1 WHERE user_id = $1 AND operation_id = 'm5-stale' AND state = 'running'`, bob.id)
		if err != nil {
			t.Fatal(err)
		}
		taken = tag.RowsAffected() == 1
	}
	if text := <-staleAnswer; !taken || !strings.Contains(text, "OPERATION_TAKEN_OVER") || withText(dev, "SLOW M5 перехват") != 0 {
		t.Fatalf("stale attempt: taken %v, %s, %d tasks", taken, text, withText(dev, "SLOW M5 перехват"))
	}
	refusedWith(stale, "OPERATION_RUNNING") // the new holder's lease is live
	if _, err := testDB.Pool.Exec(context.Background(),
		`UPDATE smart_task_operations SET lease_until = now() - interval '1 second' WHERE user_id = $1 AND operation_id = 'm5-stale'`, bob.id); err != nil {
		t.Fatal(err)
	}
	if again := created(stale); again.Replayed || withText(dev, "SLOW M5 перехват") != 1 || !created(stale).Replayed {
		t.Fatalf("after the lease ran out: %+v, %d tasks", again, withText(dev, "SLOW M5 перехват"))
	}
	// Old records go 7 days after their last change; fresh ones stay.
	if _, err := testDB.Pool.Exec(context.Background(),
		`UPDATE smart_task_operations SET updated_at = now() - interval '8 days' WHERE user_id = $1 AND operation_id = 'm5-stale'`, bob.id); err != nil {
		t.Fatal(err)
	}
	var left, old int
	if n, err := testDB.Q.DeleteOldSmartTaskOperations(context.Background()); err != nil || n != 1 {
		t.Fatalf("cleanup: %d %v", n, err)
	}
	_ = testDB.Pool.QueryRow(context.Background(), `SELECT count(*) FILTER (WHERE operation_id <> 'm5-stale'), count(*) FILTER (WHERE operation_id = 'm5-stale')
		FROM smart_task_operations WHERE user_id = $1`, bob.id).Scan(&left, &old)
	if left == 0 || old != 0 {
		t.Fatalf("cleanup: %d fresh, %d old", left, old)
	}

	// M6: the model never sees SEC (no rights) or PPL (for people) through MCP; the app's dialog
	// still offers PPL to the person.
	created(map[string]any{"workspace": wid, "text": "ROUTE=DEV M6 доски"})
	seen := smartLastSeen()
	if !strings.Contains(seen, `"key":"PRV"`) || strings.Contains(seen, `"key":"SEC"`) || strings.Contains(seen, "Секрет") ||
		strings.Contains(seen, `"key":"PPL"`) || strings.Contains(seen, "Люди") {
		t.Fatalf("boards offered through MCP: %s", seen)
	}
	refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=PPL туда нельзя"}, "AI_BAD_ANSWER")
	if len(listTasks(t, o, ppl.GetId(), nil)) != 0 || len(listTasks(t, o, sec.GetId(), nil)) != 0 {
		t.Fatal("a task on PPL or SEC")
	}
	resetLimits()
	var res v1.CreateSmartTaskResponse
	bob.must(201, "POST", "/api/workspaces/"+wid+"/smart-tasks", &v1.CreateSmartTaskRequest{Text: "ROUTE=PPL из приложения"}, &res)
	if res.GetTask().GetBoardId() != ppl.GetId() {
		t.Fatalf("the app's smart task on PPL: %v", &res)
	}
	// Only boards of people left: HUMANS_ONLY before any model call.
	for _, x := range []*v1.Board{dev, ins, dup, prv} {
		patchBoard(t, o, x.GetId(), &v1.UpdateBoardRequest{HumansOnly: &on}, 200)
	}
	refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=DEV люди"}, "HUMANS_ONLY", "for people only")
	off := false
	for _, x := range []*v1.Board{dev, ins, dup, prv} {
		patchBoard(t, o, x.GetId(), &v1.UpdateBoardRequest{HumansOnly: &off}, 200)
	}
	// Rights change after the first call: the replay gives no data of a task bob no longer sees.
	p := created(map[string]any{"workspace": wid, "text": "ROUTE=PRV приватная", "operation_id": "m6-rights"})
	setBoardPerms(o, prv.GetId(), 200, creatorOv(o))
	if text := refusedWith(map[string]any{"workspace": wid, "text": "ROUTE=PRV приватная", "operation_id": "m6-rights"}, "OPERATION_TASK_GONE"); strings.Contains(text, p.Key) || strings.Contains(text, p.Title) {
		t.Fatalf("a closed task's data: %s", text)
	}
	// A bot is refused (by the tool, and the REST route refuses bots too).
	bt := createBot(t, o, wid, "smartbot340")
	giveBot(t, o, wid, bt, "Boards340", perm.ViewBoard|perm.CreateTasks)
	if text, isErr := mcpTool(t, bt, "create_smart_task", map[string]any{"workspace": wid, "text": "ROUTE=DEV бот"}); !isErr || !strings.Contains(text, "not with a bot token") {
		t.Fatalf("bot: %v %s", isErr, text)
	}
	bc := &client{t: t, token: bt.token}
	if st := bc.do("POST", "/api/workspaces/"+wid+"/smart-tasks", &v1.CreateSmartTaskRequest{Text: "ROUTE=DEV бот"}, nil); st != 403 {
		t.Fatalf("bot REST: %d", st)
	}
	// create_task works as before (no AI, no operation).
	if text := mcpToolText(t, access, "create_task", map[string]any{"board": "DEV", "title": "обычная"}); !strings.Contains(text, `"key":"DEV-`) {
		t.Fatalf("create_task: %s", text)
	}
}
