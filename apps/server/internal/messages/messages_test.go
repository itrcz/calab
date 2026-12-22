package messages

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestParsePage(t *testing.T) {
	id := uuid.New()
	p, err := ParsePage(httptest.NewRequest("GET", "/?before="+id.String()+"&limit=10", nil)) //nolint:noctx // test
	if err != nil || p.Before == nil || *p.Before != id || p.After != nil || p.Limit != 10 {
		t.Fatalf("%+v %v", p, err)
	}
	if p, _ := ParsePage(httptest.NewRequest("GET", "/", nil)); p.Limit != DefaultLimit || p.Before != nil { //nolint:noctx // test
		t.Fatalf("defaults: %+v", p)
	}
	for _, q := range []string{"limit=0", "limit=101", "limit=x", "before=nope", "before=" + id.String() + "&after=" + id.String()} {
		if _, err := ParsePage(httptest.NewRequest("GET", "/?"+q, nil)); err == nil { //nolint:noctx // test
			t.Errorf("%s accepted", q)
		}
	}
}

// TestThreadsPage: the page of GET /api/me/threads and GET /api/rooms/{id}/threads (CBF-337).
func TestThreadsPage(t *testing.T) {
	id := uuid.New()
	lim, before, err := threadsPage(httptest.NewRequest("GET", "/?before="+id.String()+"&limit=50", nil)) //nolint:noctx // test
	if err != nil || before == nil || *before != id || lim != 50 {
		t.Fatalf("%d %v %v", lim, before, err)
	}
	if lim, before, err := threadsPage(httptest.NewRequest("GET", "/", nil)); err != nil || lim != threadsListDefault || before != nil { //nolint:noctx // test
		t.Fatalf("defaults: %d %v %v", lim, before, err)
	}
	for _, q := range []string{"limit=0", "limit=51", "limit=x", "before=nope"} {
		if _, _, err := threadsPage(httptest.NewRequest("GET", "/?"+q, nil)); err == nil { //nolint:noctx // test
			t.Errorf("%s accepted", q)
		}
	}
}

func TestValidateContent(t *testing.T) {
	if ValidateContent("hi", 0) != nil || ValidateContent("", 1) != nil || ValidateContent(strings.Repeat("я", 4000), 0) != nil {
		t.Fatal("valid content rejected")
	}
	if ValidateContent("  \n", 0) == nil || ValidateContent(strings.Repeat("a", 4001), 3) == nil {
		t.Fatal("invalid content accepted")
	}
}

func TestParseAttachments(t *testing.T) {
	a, b := uuid.NewString(), uuid.NewString()
	if ids, err := parseAttachments([]string{a, b}); err != nil || len(ids) != 2 {
		t.Fatal(err)
	}
	if _, err := parseAttachments([]string{a, a}); err == nil {
		t.Fatal("duplicate accepted")
	}
	many := make([]string, 21)
	for i := range many {
		many[i] = uuid.NewString()
	}
	if _, err := parseAttachments(many); err == nil {
		t.Fatal("21 attachments accepted")
	}
}

func TestParseMentions(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	users, all := ParseMentions("hi @" + a.String() + ", @" + strings.ToUpper(b.String()) + " and @" + a.String() +
		" mail@" + b.String() + " `@everyone` ```\n@here\n``` @everyone2")
	if len(users) != 2 || users[0] != a || users[1] != b || all {
		t.Fatalf("users %v everyone %v", users, all)
	}
	if _, all := ParseMentions("(@here)"); !all {
		t.Fatal("@here")
	}
	if _, all := ParseMentions("@Everyone!"); !all {
		t.Fatal("@everyone is case-insensitive")
	}
	// A role is mentioned only by its token @&<role_id> (ADR-0188): a typed role name is plain
	// text, and the role token is not a user mention.
	if users, all := ParseMentions("@Дизайн @design please look @&" + a.String()); len(users) != 0 || all {
		t.Fatalf("a role parsed as a user mention: %v %v", users, all)
	}
	var sb strings.Builder
	for range maxMentions + 10 {
		sb.WriteString("@" + uuid.NewString() + " ")
	}
	if users, _ := ParseMentions(sb.String()); len(users) != maxMentions {
		t.Fatalf("cap: %d", len(users))
	}
}

func TestParseRoleMentions(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	got := ParseRoleMentions("hi @&" + a.String() + " and @&" + strings.ToUpper(b.String()) + ", again @&" + a.String() +
		" mail@&" + b.String() + " `@&" + a.String() + "` @" + a.String())
	if len(got) != 2 || got[0] != a || got[1] != b {
		t.Fatalf("roles %v", got)
	}
	if got := ParseRoleMentions("```\n@&" + a.String() + "\n```"); len(got) != 0 {
		t.Fatalf("role in a code block: %v", got)
	}
	if got := ParseRoleMentions("@& " + a.String() + " @&" + a.String() + "x"); len(got) != 0 {
		t.Fatalf("broken tokens: %v", got)
	}
	var sb strings.Builder
	for range maxRoleMentions + 5 {
		sb.WriteString("@&" + uuid.NewString() + " ")
	}
	if got := ParseRoleMentions(sb.String()); len(got) != maxRoleMentions {
		t.Fatalf("cap: %d", len(got))
	}
}
