//go:build integration

package app_test

import (
	"slices"
	"strconv"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// labPushOn is a GitLab push of one commit with message msg to branch.
func labPushOn(branch, msg, commit string) []byte {
	return []byte(`{"object_kind":"push","before":"` + sha('1') + `","after":"` + commit + `","ref":"refs/heads/` + branch + `",` +
		`"user_username":"jsmith","project":{"path_with_namespace":"gptunnel/gpt","web_url":"https://git.example/gptunnel/gpt","default_branch":"main"},` +
		`"commits":[{"id":"` + commit + `","message":"` + msg + `","url":"https://git.example/c/` + commit + `","author":{"name":"J"}}]}`)
}

// CBF-315: a commit on another task's branch only mentions a task — shown, but it neither fires
// the task's rules nor brings it into a release; a person removes a wrong link from the task, and
// no delivery brings it back.
func TestGitLinkMentionAndUnlink(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Dev", Key: "DEV"}, 201)
	ready := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_STARTED)
	deployed := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED)
	o.must(200, "PUT", "/api/boards/"+b.GetId()+"/git", &v1.SetBoardGitRequest{Provider: v1.GitProvider_GIT_PROVIDER_GITLAB, Secret: "gitlab-token-0123456789"}, nil)
	send := gitlabHook(t, b.GetId(), "gitlab-token-0123456789")
	createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "prod → deployed",
		Trigger:   &v1.RuleTrigger{Kind: &v1.RuleTrigger_Release_{Release: &v1.RuleTrigger_Release{Environments: []string{"prod"}}}},
		Condition: &v1.TaskFilter{Conditions: []*v1.TaskCondition{{Field: v1.TaskField_TASK_FIELD_STATUS, Op: v1.TaskOp_TASK_OP_IS, Values: []string{ready}}}},
		Actions:   []*v1.RuleAction{doStatus(deployed)}}, 201)
	own := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Own work", StatusId: ready}, 201)
	other := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Only mentioned", StatusId: ready}, 201)
	bt := createBot(t, o, wid, "ci")
	setBoardPerms(o, b.GetId(), 200, userOv(bt.id, perm.ViewBoard|perm.EditTasks, 0))
	release := func(name string, sh byte, commits ...string) []string {
		t.Helper()
		var out v1.BoardReleaseResponse
		bt.must(200, "POST", "/api/boards/"+b.GetId()+"/releases", &v1.CreateBoardReleaseRequest{Name: name, Sha: sha(sh), Commits: commits}, &out)
		return out.GetAddedKeys()
	}
	links := func(id string) []*v1.TaskGitLink {
		t.Helper()
		return getTask(t, o, id).GetTask().GetGitLinks()
	}

	// «commit pushed → Todo»: it must not reach the task that is only mentioned.
	todo := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_UNSTARTED)
	gitRule(t, o, b.GetId(), "pushed → todo", v1.RuleGitEvent_RULE_GIT_EVENT_COMMIT_PUSHED, nil, doStatus(todo))

	// The merge of main into the own task's branch names the other task in its message.
	branch := "feature/" + strings.ToLower(own.GetKey()) + "-x"
	msg := own.GetKey() + " merge main (" + other.GetKey() + ")"
	send("Push Hook", labPushOn(branch, msg, sha('c')))
	if l := links(own.GetId()); len(l) != 1 || l[0].GetMention() {
		t.Fatalf("own links: %v", l)
	}
	ol := links(other.GetId())
	if len(ol) != 1 || !ol[0].GetMention() || ol[0].GetRef() != sha('c') {
		t.Fatalf("mentioned links: %v", ol)
	}
	if s := getTask(t, o, other.GetId()).GetTask().GetStatusId(); s != ready {
		t.Fatalf("a mention fired the commit rule: status %s", s)
	}
	if s := getTask(t, o, own.GetId()).GetTask().GetStatusId(); s != todo {
		t.Fatalf("the own commit did not fire the rule: status %s", s)
	}
	patchTask(t, o, own.GetId(), &v1.UpdateTaskRequest{StatusId: &ready}, 200)

	// The branch merged into main: GitLab re-sends its commits on the push to main (no
	// «distinct» flag) — the mention stays a mention.
	send("Push Hook", labPushOn("main", msg, sha('c')))
	if ol = links(other.GetId()); len(ol) != 1 || !ol[0].GetMention() {
		t.Fatalf("the re-sent commit became the mentioned task's own: %v", ol)
	}

	// The release with that commit: only the own task enters it.
	if keys := release("A", 'd', sha('c')); !slices.Equal(keys, []string{own.GetKey()}) {
		t.Fatalf("release A: %q", keys)
	}
	if got := getTask(t, o, other.GetId()).GetTask(); got.GetStatusId() != ready || len(got.GetReleases()) != 0 {
		t.Fatalf("the mentioned task moved: %s %v", got.GetStatusId(), got.GetReleases())
	}

	// A wrong merge request linked by its title: removed by hand.
	send("Merge Request Hook", labMerged("https://git.example", other.GetKey(), 1965, sha('a'), sha('b')))
	var pr *v1.TaskGitLink
	for _, l := range links(other.GetId()) {
		if l.GetKind() == v1.TaskGitLinkKind_TASK_GIT_LINK_KIND_PR {
			pr = l
		}
	}
	if pr == nil {
		t.Fatal("no merge request link")
	}
	anyGit := createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "any git",
		Trigger: &v1.RuleTrigger{Kind: &v1.RuleTrigger_Git_{Git: &v1.RuleTrigger_Git{}}}, Actions: []*v1.RuleAction{doComment("git")}}, 201)
	path := "/api/tasks/" + other.GetId() + "/git-links/" + pr.GetId()
	bob.must(403, "DELETE", path, nil, nil) // a member who may not edit the task
	o.must(422, "DELETE", "/api/tasks/"+other.GetId()+"/git-links/nope", nil, nil)
	o.must(204, "DELETE", "/api/tasks/"+own.GetId()+"/git-links/"+pr.GetId(), nil, nil) // another task's link: nothing
	if len(links(other.GetId())) != 2 {
		t.Fatal("a link of another task was removed")
	}
	o.must(204, "DELETE", path, nil, nil)
	o.must(204, "DELETE", path, nil, nil) // a repeat
	if runs := ruleRuns(t, o, anyGit.GetId()); len(runs) != 0 {
		t.Fatalf("an unlink ran the «any Git event» rule: %d runs", len(runs))
	}
	got := getTask(t, o, other.GetId()).GetTask()
	if len(got.GetGitLinks()) != 1 || got.GetGitLinksCount() != 1 {
		t.Fatalf("after unlink: %v (count %d)", got.GetGitLinks(), got.GetGitLinksCount())
	}

	// The journal says who removed what.
	var page v1.TaskActivityPage
	o.must(200, "GET", "/api/tasks/"+other.GetId()+"/activity?limit=100", nil, &page)
	unlinked := 0
	for _, it := range page.GetItems() {
		a := it.GetActivity()
		if a.GetKind() == "git" && a.GetAfter().GetFields()["event"].GetStringValue() == "UNLINKED" {
			unlinked++
			if a.GetActorId() != o.id || a.GetAfter().GetFields()["ref"].GetStringValue() != "1965" {
				t.Fatalf("unlink entry: %v", a)
			}
		}
	}
	if unlinked != 1 {
		t.Fatalf("unlink entries: %d", unlinked)
	}

	// Redelivered or updated, the removed merge request stays off the task, and its merge
	// commit no longer brings the task into a release.
	send("Merge Request Hook", labMerged("https://git.example", other.GetKey(), 1965, sha('a'), sha('b')))
	for _, l := range links(other.GetId()) {
		if l.GetKind() == v1.TaskGitLinkKind_TASK_GIT_LINK_KIND_PR {
			t.Fatalf("the removed link came back: %v", l)
		}
	}
	if keys := release("B", 'e', sha('a')); len(keys) != 0 {
		t.Fatalf("release B: %q", keys)
	}
}

// labMergedDesc is a merged GitLab merge request of branch feature/x with title and description.
func labMergedDesc(iid int, title, desc, merge string) []byte {
	n := strconv.Itoa(iid)
	return []byte(`{"object_kind":"merge_request","user":{"username":"jsmith"},` +
		`"project":{"path_with_namespace":"gptunnel/gpt","web_url":"https://git.example/gptunnel/gpt"},` +
		`"object_attributes":{"iid":` + n + `,"title":"` + title + `","description":"` + desc + `","url":"https://git.example/gptunnel/gpt/-/merge_requests/` + n + `",` +
		`"state":"merged","action":"update","source_branch":"feature/x","target_branch":"main",` +
		`"merge_commit_sha":"` + merge + `","last_commit":{"id":"` + sha('9') + `"}}}`)
}

// A merge request's link follows its latest delivery (CBF-315): «Fixes» dropped from the
// description makes the task a mention, and the merge request no longer brings it into a release.
func TestGitLinkPullRequestMentionFollowsDelivery(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Dev", Key: "DEV"}, 201)
	ready := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_STARTED)
	o.must(200, "PUT", "/api/boards/"+b.GetId()+"/git", &v1.SetBoardGitRequest{Provider: v1.GitProvider_GIT_PROVIDER_GITLAB, Secret: "gitlab-token-0123456789"}, nil)
	send := gitlabHook(t, b.GetId(), "gitlab-token-0123456789")
	task := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Named in a description", StatusId: ready}, 201)
	bt := createBot(t, o, wid, "ci")
	setBoardPerms(o, b.GetId(), 200, userOv(bt.id, perm.ViewBoard|perm.EditTasks, 0))
	pr := func() *v1.TaskGitLink {
		t.Helper()
		for _, l := range getTask(t, o, task.GetId()).GetTask().GetGitLinks() {
			if l.GetKind() == v1.TaskGitLinkKind_TASK_GIT_LINK_KIND_PR {
				return l
			}
		}
		t.Fatal("no merge request link")
		return nil
	}

	send("Merge Request Hook", labMergedDesc(5, "Other work", "Fixes "+task.GetKey(), sha('a')))
	if pr().GetMention() {
		t.Fatal("«Fixes» made a mention")
	}
	send("Merge Request Hook", labMergedDesc(5, "Other work", "After "+task.GetKey(), sha('a')))
	if !pr().GetMention() {
		t.Fatal("the link did not follow the edited description")
	}
	var out v1.BoardReleaseResponse
	bt.must(200, "POST", "/api/boards/"+b.GetId()+"/releases", &v1.CreateBoardReleaseRequest{Name: "A", Sha: sha('d'), Commits: []string{sha('a')}}, &out)
	if len(out.GetAddedKeys()) != 0 {
		t.Fatalf("a mention entered the release: %q", out.GetAddedKeys())
	}
	send("Merge Request Hook", labMergedDesc(5, "["+task.GetKey()+"] Own work", "", sha('a')))
	if pr().GetMention() {
		t.Fatal("a key in the title did not make the link own again")
	}
}
