//go:build integration

package app_test

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/perm"
)

// TestSIPJournalRecordings (CBF-314 R6): SipJournalEntry.has_recording and filter=recorded follow
// the detail's «Запись» exactly — a stored recording whose Disk file is not in the trash and gives
// the reader DISK_VIEW — for the owner, a party of the calls, VIEW_JOURNALS without the folder,
// a file shared on its own and a bot; filter=recorded pages only those, with cursors from them;
// SIP_JOURNAL_ENTRY carries the flag per recipient once the recording is stored.
func TestSIPJournalRecordings(t *testing.T) {
	ctx := context.Background()
	a, _, _, _ := inboundApp(t)
	o := owner(t)
	wid := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	ws := uuid.MustParse(wid)
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	bob := register(t, invite(t, o, wid)) // a party of every call, no VIEW_JOURNALS
	jay := register(t, invite(t, o, wid)) // VIEW_JOURNALS, no access to the recordings
	journals := newRole(t, o, wid, "Journals", perm.ViewJournals)
	if st, _ := setMemberRoles(o, wid, jay.id, journals.GetId()); st != 200 {
		t.Fatalf("jay's role: %d", st)
	}
	bot := createBot(t, o, wid, "calls")
	if st, _ := setMemberRoles(o, wid, bot.id, journals.GetId()); st != 200 {
		t.Fatalf("the bot's role: %d", st)
	}
	base := "/api/workspaces/" + wid + "/sip"
	o.must(200, "PUT", base, &v1.PutSipSettingsRequest{Enabled: true, Provider: "Zadarma", Host: "203.0.113.10", CallerId: "+74951230614"}, nil)

	// The Disk as ADR-0131 files recordings: /phone_recordings (restricted, the owner's) / a folder per day.
	on := true
	folder := func(name, parent string) string {
		t.Helper()
		var f v1.DiskItemResponse
		o.must(201, "POST", "/api/workspaces/"+wid+"/disk/folders", &v1.CreateDiskFolderRequest{Name: name, ParentId: parent}, &f)
		return f.GetItem().GetId()
	}
	root := folder("phone_recordings", "")
	o.must(200, "PUT", "/api/disk/items/"+root+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: &on}, nil)
	day1, day2 := folder("2026_12_13", root), folder("2026_12_14", root)

	// Calls, oldest first; rec: the day folder of its stored recording ("" = none).
	t0 := time.Now().Add(-time.Hour).Truncate(time.Second)
	items := map[string]string{} // call → its recording's Disk item
	call := func(i int, rec string) string {
		t.Helper()
		id := uuid.Must(uuid.NewV7())
		number := "+7916000000" + strconv.Itoa(i)
		if _, err := testDB.Q.InsertSipCall(ctx, sqlc.InsertSipCallParams{ID: id, WorkspaceID: ws, Number: number,
			ParticipantIdentity: "sip_" + id.String(), Origin: "inbound", PeerE164: number}); err != nil {
			t.Fatal(err)
		}
		if _, err := testDB.Pool.Exec(ctx, `UPDATE sip_calls SET direction = 'in', status = 'ended', reason = 'hangup', started_at = $2::timestamptz,
			answered_at = $2::timestamptz, ended_at = $2::timestamptz + interval '1 minute' WHERE id = $1`, id, t0.Add(time.Duration(i)*time.Minute)); err != nil {
			t.Fatal(err)
		}
		parties, _ := json.Marshal([]map[string]any{{"user_id": bob.id, "placed": false, "rang": true, "answered": true, "transferred": false}})
		if err := testDB.Q.UpsertSipCallParties(ctx, sqlc.UpsertSipCallPartiesParams{CallID: id, Parties: parties}); err != nil {
			t.Fatal(err)
		}
		if rec == "" {
			return id.String()
		}
		code, f := diskUpload(t, o.token, wid, rec, id.String()+".ogg", []byte("OggS"))
		if code != 201 {
			t.Fatalf("upload: %d", code)
		}
		r, err := testDB.Q.InsertSipCallRecording(ctx, sqlc.InsertSipCallRecordingParams{ID: uuid.Must(uuid.NewV7()), WorkspaceID: ws, CallID: id,
			Direction: "in", Number: "+79160000000", LkRoom: "sipin_x", File: ""})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := testDB.Pool.Exec(ctx, `UPDATE sip_call_recordings SET status = 'stored', stopped_at = started_at + interval '62 seconds',
			disk_item_id = $2::uuid, file_id = (SELECT file_id FROM disk_items WHERE id = $2::uuid) WHERE id = $1`, r.ID, f.GetId()); err != nil {
			t.Fatal(err)
		}
		items[id.String()] = f.GetId()
		return id.String()
	}
	c0 := call(0, "")
	c1 := call(1, day1)
	c2 := call(2, day1)
	c3 := call(3, day2)
	c4 := call(4, day2)
	c5 := call(5, day1) // goes to the trash
	c6 := call(6, "")
	all := []string{c6, c5, c4, c3, c2, c1, c0} // newest first
	o.must(200, "POST", "/api/disk/items/"+items[c5]+"/trash", nil, nil)

	type reader struct {
		name  string
		c     *client
		scope string
	}
	readers := []reader{{"owner", o.client, "all"}, {"bob", bob.client, "mine"}, {"jay", jay.client, "all"}, {"bot", bot.client, "all"}}
	// flags reads the whole journal page and checks every flag against the detail's recording.
	flags := func(r reader) []string {
		t.Helper()
		var list v1.ListSipJournalResponse
		r.c.must(200, "GET", base+"/journal?scope="+r.scope, nil, &list)
		if got := journalIDs(&list); !slices.Equal(got, all) {
			t.Fatalf("%s: journal %v", r.name, got)
		}
		with := []string{}
		for _, e := range list.GetEntries() {
			var d v1.GetSipJournalEntryResponse
			r.c.must(200, "GET", base+"/journal/"+e.GetCall().GetId(), nil, &d)
			if e.GetHasRecording() != (d.GetRecording() != nil) || d.GetEntry().GetHasRecording() != e.GetHasRecording() {
				t.Fatalf("%s: call %s flag %v, detail %v", r.name, e.GetCall().GetId(), e.GetHasRecording(), d.GetRecording())
			}
			if e.GetHasRecording() {
				with = append(with, e.GetCall().GetId())
			}
		}
		return with
	}
	// recorded walks filter=recorded a page of one at a time: only flagged entries, every cursor
	// from a returned entry.
	recorded := func(r reader) []string {
		t.Helper()
		got, cursor := []string{}, ""
		for range 10 {
			var page v1.ListSipJournalResponse
			r.c.must(200, "GET", base+"/journal?scope="+r.scope+"&filter=recorded&limit=1&cursor="+cursor, nil, &page)
			for _, e := range page.GetEntries() {
				if !e.GetHasRecording() {
					t.Fatalf("%s: unflagged %s in filter=recorded", r.name, e.GetCall().GetId())
				}
				got = append(got, e.GetCall().GetId())
			}
			if page.GetNextCursor() == "" {
				return got
			}
			if len(page.GetEntries()) != 1 {
				t.Fatalf("%s: a short page with a cursor: %v", r.name, &page)
			}
			cursor = page.GetNextCursor()
		}
		t.Fatalf("%s: filter=recorded does not end", r.name)
		return nil
	}
	check := func(r reader, want ...string) {
		t.Helper()
		if got := flags(r); !slices.Equal(got, want) {
			t.Fatalf("%s: flagged %v, want %v", r.name, got, want)
		}
		if got := recorded(r); !slices.Equal(got, want) {
			t.Fatalf("%s: filter=recorded %v, want %v", r.name, got, want)
		}
	}

	// The owner plays every stored recording but the trashed one; nobody else sees any.
	check(readers[0], c4, c3, c2, c1)
	check(readers[1])
	check(readers[2])
	check(readers[3])

	// bob gets the first day folder: his calls of that day only.
	o.must(200, "PUT", "/api/disk/items/"+day1+"/permissions", &v1.UpdateDiskPermissionsRequest{Entries: []*v1.DiskPermissionEntry{
		{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: bob.id, Allow: uint64(perm.DiskView)}}}, nil)
	check(readers[1], c2, c1)
	check(readers[2])
	// One file of the second day shared with jay alone (its own class); one denied to bob inside
	// his folder.
	o.must(200, "PUT", "/api/disk/items/"+items[c3]+"/permissions", &v1.UpdateDiskPermissionsRequest{Entries: []*v1.DiskPermissionEntry{
		{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: jay.id, Allow: uint64(perm.DiskView)}}}, nil)
	o.must(200, "PUT", "/api/disk/items/"+items[c1]+"/permissions", &v1.UpdateDiskPermissionsRequest{Entries: []*v1.DiskPermissionEntry{
		{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: bob.id, Deny: uint64(perm.DiskView)}}}, nil)
	check(readers[2], c3)
	check(readers[1], c2)
	check(readers[0], c4, c3, c2, c1)
	// The bot, like the detail: the role's share of the second day.
	o.must(200, "PUT", "/api/disk/items/"+day2+"/permissions", &v1.UpdateDiskPermissionsRequest{Entries: []*v1.DiskPermissionEntry{
		{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_ROLE, TargetId: journals.GetId(), Allow: uint64(perm.DiskView)}}}, nil)
	check(readers[3], c4, c3)
	check(readers[2], c4, c3)
	// A file moved to the trash drops out at once.
	o.must(200, "POST", "/api/disk/items/"+items[c4]+"/trash", nil, nil)
	check(readers[2], c3)
	check(readers[0], c3, c2, c1)
	// The contact card's calls carry the same flag as the pages and the detail.
	var contact v1.SipContactResponse
	o.must(201, "POST", base+"/contacts", &v1.SipContactInput{Name: "Recorded", Phones: []*v1.SipContactPhone{
		{Number: "+79160000001"}, {Number: "+79160000002"}, {Number: "+79160000003"}, {Number: "+79160000004"}}}, &contact)
	card := func(r reader, want ...string) {
		t.Helper()
		var gc v1.GetSipContactResponse
		r.c.must(200, "GET", base+"/contacts/"+contact.GetContact().GetId(), nil, &gc)
		if got := journalIDs(&v1.ListSipJournalResponse{Entries: gc.GetCalls()}); !slices.Equal(got, []string{c4, c3, c2, c1}) {
			t.Fatalf("%s: the card's calls %v", r.name, got)
		}
		with := []string{}
		for _, e := range gc.GetCalls() {
			if e.GetHasRecording() {
				with = append(with, e.GetCall().GetId())
			}
		}
		if !slices.Equal(with, want) {
			t.Fatalf("%s: the card flags %v, want %v", r.name, with, want)
		}
	}
	if st, _ := setMemberRoles(o, wid, bob.id, newRole(t, o, wid, "Calls", perm.PlaceCalls).GetId()); st != 200 { // the section, his own calls
		t.Fatalf("bob's role: %d", st)
	}
	card(readers[0], c3, c2, c1)
	card(readers[1], c2)
	card(readers[2], c3)

	// The access class of filter=recorded is «folder + owner» (review): two plain files of one
	// folder differ for the member who owns one of them.
	c8, c9 := call(8, day2), call(9, day2)
	all = append([]string{c9, c8}, all...)
	sql := func(q string, args ...any) {
		t.Helper()
		if _, err := testDB.Pool.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	sql(`UPDATE disk_items SET owner_id = $2 WHERE id = $1`, items[c8], bob.id)
	check(readers[0], c9, c8, c3, c2, c1)
	check(readers[1], c8, c2)
	check(readers[2], c9, c8, c3)
	check(readers[3], c9, c8, c3)
	// A file moved to another folder takes that folder's access.
	sql(`UPDATE disk_items SET parent_id = $2 WHERE id = $1`, items[c9], day1)
	check(readers[1], c9, c8, c2)
	check(readers[2], c8, c3)
	// A file made «Только выбранные» leaves its folder's class: its owner alone.
	o.must(200, "PUT", "/api/disk/items/"+items[c9]+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: &on}, nil)
	check(readers[1], c8, c2)
	check(readers[2], c8, c3)
	check(readers[0], c9, c8, c3, c2, c1)
	// A recording row without a file (its Disk file deleted for good) is no recording for anyone.
	sql(`UPDATE sip_call_recordings SET file_id = NULL WHERE call_id = $1`, c8)
	sql(`UPDATE sip_call_recordings SET disk_item_id = NULL WHERE call_id = $1`, c9)
	check(readers[0], c3, c2, c1)
	check(readers[1], c2)
	check(readers[2], c3)
	check(readers[3], c3)
	// The filter composes with the others; a bad value is still 422.
	var page v1.ListSipJournalResponse
	o.must(200, "GET", base+"/journal?scope=all&filter=recorded&q=79160000002", nil, &page)
	if got := journalIDs(&page); !slices.Equal(got, []string{c2}) {
		t.Fatalf("recorded + q: %v", got)
	}
	o.must(422, "GET", base+"/journal?filter=recordings", nil, nil)

	// Live: the recording of a new call is stored — SIP_JOURNAL_ENTRY with ▶ for the owner and
	// bob (day 1 is his); jay, who cannot play it, gets no event at all (it would tell him of
	// the recording), and nobody gets one for a recording that failed or whose file is trashed.
	oG, bobG, jayG := dialGW(t), dialGW(t), dialGW(t)
	oG.identify(o.token)
	bobG.identify(bob.token)
	jayG.identify(jay.token)
	c7 := call(7, day1)
	a.SIP.RecordingEvent(ctx, uuid.MustParse(c7), "stored")
	live := func(g *gw) bool {
		t.Helper()
		ch := g.wait("SIP_JOURNAL_ENTRY of the stored recording", func(e *v1.DispatchEvent) bool {
			return e.GetSipJournalEntry().GetEntry().GetCall().GetId() == c7
		}).GetSipJournalEntry()
		if len(ch.GetRecordingAccess()) != 0 {
			t.Fatal("the recording's access chain reached a client")
		}
		return ch.GetEntry().GetHasRecording()
	}
	if !live(oG) || !live(bobG) {
		t.Fatal("SIP_JOURNAL_ENTRY: has_recording is not per recipient")
	}
	c10 := call(10, day1)
	o.must(200, "POST", "/api/disk/items/"+items[c10]+"/trash", nil, nil)
	a.SIP.RecordingEvent(ctx, uuid.MustParse(c10), "stored")
	a.SIP.RecordingEvent(ctx, uuid.MustParse(c0), "failed")
	journal := func(e *v1.DispatchEvent) bool { return e.GetSipJournalEntry() != nil }
	jayG.quiet("SIP_JOURNAL_ENTRY of a recording jay cannot play", 400*time.Millisecond, journal)
	oG.quiet("SIP_JOURNAL_ENTRY of a trashed or failed recording", 100*time.Millisecond, journal)
}
