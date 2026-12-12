//go:build integration

package app_test

import (
	"context"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// textRoomAny is textRoom for any token holder (a bot too).
func textRoomAny(t *testing.T, u musty, wsID, name string, private bool) string {
	t.Helper()
	var cr v1.CreateRoomResponse
	u.must(201, "POST", "/api/workspaces/"+wsID+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_TEXT, Name: name, IsPrivate: private}, &cr)
	return cr.GetRoom().GetId()
}

// TestBotBoardRecordedToAuthor (CBF-267, ADR-0190 §3): a board a bot creates is recorded to the
// bot's author when they are a member with CREATE_BOARDS — the author sees and manages the
// private board at once, and the bot keeps every right of the creator. An author without the bit
// does not get the board: the workspace owner is recorded instead.
func TestBotBoardRecordedToAuthor(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carl := register(t, invite(t, o, wid)) // owns a bot and may create boards
	if st, _ := setMemberRoles(o, wid, carl.id, newRole(t, o, wid, "cbf267a", perm.CreateBoards|perm.ManageBots).GetId()); st != 200 {
		t.Fatalf("assign roles: %d", st)
	}
	mine := createBot(t, carl, wid, "own267")
	if st, _ := setMemberRoles(o, wid, mine.id, newRole(t, o, wid, "cbf267b", perm.CreateBoards).GetId()); st != 200 {
		t.Fatalf("assign the bot a role: %d", st)
	}

	// The author's bot: the board is carl's from the first moment, private included.
	b := createBoard(t, mine, wid, &v1.CreateBoardRequest{Name: "Бота", Key: "BOT", IsPrivate: true}, 201)
	if b.GetCreatedBy() != carl.id {
		t.Fatalf("created_by %q, want the author %q", b.GetCreatedBy(), carl.id)
	}
	carl.must(200, "GET", "/api/boards/"+b.GetId(), nil, nil)
	renamed := "Правка автора"
	carl.must(200, "PATCH", "/api/boards/"+b.GetId(), &v1.UpdateBoardRequest{Name: &renamed}, nil)
	byBot := "Правка бота"
	mine.must(200, "PATCH", "/api/boards/"+b.GetId(), &v1.UpdateBoardRequest{Name: &byBot}, nil)
	dave := register(t, invite(t, o, wid))
	dave.must(404, "GET", "/api/boards/"+b.GetId(), nil, nil)

	// A public board goes to the author as well.
	pub := createBoard(t, mine, wid, &v1.CreateBoardRequest{Name: "Открытая", Key: "OPN"}, 201)
	if pub.GetCreatedBy() != carl.id {
		t.Fatalf("public created_by %q", pub.GetCreatedBy())
	}

	// Someone whose bot has the bit but who has it not: the workspace owner is recorded.
	rose := register(t, invite(t, o, wid))
	if st, _ := setMemberRoles(o, wid, rose.id, newRole(t, o, wid, "cbf267c", perm.ManageBots).GetId()); st != 200 {
		t.Fatalf("assign roles: %d", st)
	}
	theirs := createBot(t, rose, wid, "bitless")
	if st, _ := setMemberRoles(o, wid, theirs.id, newRole(t, o, wid, "cbf267d", perm.CreateBoards).GetId()); st != 200 {
		t.Fatalf("assign the bot a role: %d", st)
	}
	got := createBoard(t, theirs, wid, &v1.CreateBoardRequest{Name: "Мимо автора", Key: "OWN", IsPrivate: true}, 201)
	if got.GetCreatedBy() != o.id {
		t.Fatalf("created_by %q, want the workspace owner %q", got.GetCreatedBy(), o.id)
	}
	rose.must(404, "GET", "/api/boards/"+got.GetId(), nil, nil)
	o.must(200, "GET", "/api/boards/"+got.GetId(), nil, nil)
}

// TestBotDeletionHandsOver (CBF-267, ADR-0190 §4): deleting a bot moves what it still owns — a
// board created the old way, a private persistent room, wiki pages, disk folders — to its author
// (a member who sees the object), and a closed section the author cannot see to the workspace
// owner, with the private transfers journaled. Nothing loses its human access basis.
func TestBotDeletionHandsOver(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carl := register(t, invite(t, o, wid))
	if st, _ := setMemberRoles(o, wid, carl.id, newRole(t, o, wid, "cbf267e", perm.CreateBoards|perm.ManageBots).GetId()); st != 200 {
		t.Fatalf("assign roles: %d", st)
	}
	mine := createBot(t, carl, wid, "gone267")
	if st, _ := setMemberRoles(o, wid, mine.id, newRole(t, o, wid, "cbf267f", perm.CreateBoards|perm.ManageRoom).GetId()); st != 200 {
		t.Fatalf("assign the bot a role: %d", st)
	}
	ctx := context.Background()

	// A private board the bot owns the old way (before ADR-0190's creation rule).
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Старая", Key: "OLD", IsPrivate: true}, 201)
	if _, err := testDB.Pool.Exec(ctx, `UPDATE boards SET created_by = $2 WHERE id = $1`, b.GetId(), mine.id); err != nil {
		t.Fatal(err)
	}
	// A private persistent room the bot created.
	room := textRoomAny(t, mine, wid, "Комната бота", true)
	// A wiki page of the bot at the root; a closed page of its own with a child inside.
	var pg, closed, inner v1.WikiPageResponse
	mine.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Страница бота"}, &pg)
	mine.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Закрытый раздел"}, &closed)
	on := true
	mine.must(200, "PUT", "/api/wiki/pages/"+closed.GetPage().GetId()+"/permissions", &v1.UpdateWikiPermissionsRequest{Restricted: &on}, nil)
	mine.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Внутри", ParentId: closed.GetPage().GetId()}, &inner)
	// A disk folder of the bot, open, and a closed one.
	var folder, shut v1.DiskItemResponse
	mine.must(201, "POST", "/api/workspaces/"+wid+"/disk/folders", &v1.CreateDiskFolderRequest{Name: "Папка бота"}, &folder)
	mine.must(201, "POST", "/api/workspaces/"+wid+"/disk/folders", &v1.CreateDiskFolderRequest{Name: "Закрытая"}, &shut)
	mine.must(200, "PUT", "/api/disk/items/"+shut.GetItem().GetId()+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: &on}, nil)

	// Before: the author does not see the private board, the room or the closed section.
	carl.must(404, "GET", "/api/boards/"+b.GetId(), nil, nil)
	carl.must(404, "GET", "/api/wiki/pages/"+closed.GetPage().GetId(), nil, nil)

	carl.must(204, "DELETE", "/api/workspaces/"+wid+"/bots/"+mine.id, nil, nil)

	// The board, the room, the open page and the open folder are the author's now.
	var boardBy, roomBy string
	if err := testDB.Pool.QueryRow(ctx, `SELECT created_by::text FROM boards WHERE id = $1`, b.GetId()).Scan(&boardBy); err != nil || boardBy != carl.id {
		t.Fatalf("board created_by %q %v", boardBy, err)
	}
	if err := testDB.Pool.QueryRow(ctx, `SELECT created_by::text FROM rooms WHERE id = $1`, room).Scan(&roomBy); err != nil || roomBy != carl.id {
		t.Fatalf("room created_by %q %v", roomBy, err)
	}
	carl.must(200, "GET", "/api/boards/"+b.GetId(), nil, nil)
	renamed := "Теперь моя"
	carl.must(200, "PATCH", "/api/boards/"+b.GetId(), &v1.UpdateBoardRequest{Name: &renamed}, nil)
	carl.must(200, "GET", "/api/rooms/"+room, nil, nil)
	var back v1.WikiPageResponse
	carl.must(200, "GET", "/api/wiki/pages/"+pg.GetPage().GetId(), nil, &back)
	if back.GetPage().GetOwnerId() != carl.id {
		t.Fatalf("wiki owner %q", back.GetPage().GetOwnerId())
	}
	var diskBack v1.DiskItemResponse
	carl.must(200, "GET", "/api/disk/items/"+folder.GetItem().GetId(), nil, &diskBack)
	if diskBack.GetItem().GetOwnerId() != carl.id {
		t.Fatalf("disk owner %q", diskBack.GetItem().GetOwnerId())
	}

	// The closed sections the author never saw: the workspace owner, not the author.
	for _, check := range []struct {
		sql  string
		id   string
		what string
	}{
		{`SELECT owner_id::text FROM wiki_pages WHERE id = $1`, closed.GetPage().GetId(), "closed page"},
		{`SELECT owner_id::text FROM wiki_pages WHERE id = $1`, inner.GetPage().GetId(), "page inside it"},
		{`SELECT owner_id::text FROM disk_items WHERE id = $1`, shut.GetItem().GetId(), "closed folder"},
	} {
		var owner string
		if err := testDB.Pool.QueryRow(ctx, check.sql, check.id).Scan(&owner); err != nil || owner != o.id {
			t.Fatalf("%s owner %q %v, want the workspace owner", check.what, owner, err)
		}
	}
	carl.must(404, "GET", "/api/wiki/pages/"+closed.GetPage().GetId(), nil, nil)
	o.must(200, "GET", "/api/wiki/pages/"+closed.GetPage().GetId(), nil, nil)
	o.must(200, "GET", "/api/disk/items/"+shut.GetItem().GetId(), nil, nil)

	// The private transfers are journaled as take-overs from the bot.
	var audit int
	if err := testDB.Pool.QueryRow(ctx, `SELECT count(*) FROM workspace_audit WHERE kind = 'take_over' AND previous_owner_id = $1`, mine.id).Scan(&audit); err != nil || audit != 5 {
		t.Fatalf("audit rows %d %v, want 5 (board, room, closed page, its child, closed folder)", audit, err)
	}
}

// TestBotDeletionOrphansToOwner (CBF-267, ADR-0190 §4): the author gone from the workspace,
// everything goes to the workspace owner — access is never lost with the bot.
func TestBotDeletionOrphansToOwner(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carl := register(t, invite(t, o, wid))
	if st, _ := setMemberRoles(o, wid, carl.id, newRole(t, o, wid, "cbf267g", perm.CreateBoards|perm.ManageBots).GetId()); st != 200 {
		t.Fatalf("assign roles: %d", st)
	}
	mine := createBot(t, carl, wid, "left267")
	var pg v1.WikiPageResponse
	mine.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Останется"}, &pg)

	// The author leaves the workspace before the bot is deleted.
	o.must(204, "DELETE", "/api/workspaces/"+wid+"/members/"+carl.id, nil, nil)
	o.must(204, "DELETE", "/api/workspaces/"+wid+"/bots/"+mine.id, nil, nil)

	var owner string
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT owner_id::text FROM wiki_pages WHERE id = $1`, pg.GetPage().GetId()).Scan(&owner); err != nil || owner != o.id {
		t.Fatalf("owner %q %v, want the workspace owner", owner, err)
	}
	o.must(200, "GET", "/api/wiki/pages/"+pg.GetPage().GetId(), nil, nil)
}
