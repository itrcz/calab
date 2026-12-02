//go:build integration

package db

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestLegacySessionLocalAuthBackfill (CBF-209, migration 00157): a live local session of an
// account with a password, opened before 2.0, gets its created_at as the local authentication
// time; a session that already has one keeps it; guests, bots, accounts without a password,
// MCP and recovery sessions, revoked and expired sessions stay NULL. Down keeps the data.
func TestLegacySessionLocalAuthBackfill(t *testing.T) {
	ctx := context.Background()
	d := identityTestDB(t) // at 00054: before the authority columns
	member, guest, bot, nopass := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	mustIdentitySQL(t, d, `INSERT INTO users(id,email,display_name,password_hash) VALUES($1,'member@cbf209.test','Member','$argon2id$x')`, member)
	mustIdentitySQL(t, d, `INSERT INTO users(id,display_name,is_guest,guest_expires_at) VALUES($1,'Guest',true,now()+interval '7 days')`, guest)
	mustIdentitySQL(t, d, `INSERT INTO users(id,display_name,is_bot) VALUES($1,'Bot',true)`, bot)
	mustIdentitySQL(t, d, `INSERT INTO users(id,email,display_name) VALUES($1,'nopass@cbf209.test','No password')`, nopass)
	opened := time.Now().Add(-60 * 24 * time.Hour).Truncate(time.Microsecond)
	session := func(user uuid.UUID, extra string) uuid.UUID {
		t.Helper()
		id := uuid.New()
		mustIdentitySQL(t, d, `INSERT INTO sessions(id,user_id,refresh_token_hash,created_at,expires_at) VALUES($1,$2,$3,$4,now()+interval '30 days')`, id, user, id.String(), opened)
		if extra != "" {
			mustIdentitySQL(t, d, `UPDATE sessions SET `+extra+` WHERE id=$1`, id)
		}
		return id
	}
	legacy := session(member, "")
	revoked := session(member, "revoked_at=now()")
	expired := session(member, "expires_at=now()-interval '1 minute'")
	guestS, botS, nopassS := session(guest, ""), session(bot, ""), session(nopass, "")
	if err := d.MigrateTo(ctx, 156); err != nil {
		t.Fatal(err)
	}
	// Sessions of the 2.x era: a password sign-in already recorded, an MCP session, a recovery one.
	signedIn := time.Now().Add(-time.Hour).Truncate(time.Microsecond)
	recorded := session(member, "")
	mustIdentitySQL(t, d, `UPDATE sessions SET local_authenticated_at=$2 WHERE id=$1`, recorded, signedIn)
	mustIdentitySQL(t, d, `INSERT INTO mcp_oauth_clients(id,name,redirect_uris) VALUES('calab_mc_cbf209cbf209cbf209cbf209cbf209cb','MCP',ARRAY['http://127.0.0.1/cb'])`)
	mcp := session(member, "scope='mcp', mcp_client_id='calab_mc_cbf209cbf209cbf209cbf209cbf209cb'")
	ws := uuid.New()
	mustIdentitySQL(t, d, `INSERT INTO workspaces(id,slug,name,owner_id) VALUES($1,'cbf209','W',$2)`, ws, member)
	recovery := uuid.New()
	mustIdentitySQL(t, d, `INSERT INTO sessions(id,user_id,refresh_token_hash,expires_at,authority_kind,authority_workspace_id,recovery_authenticated_at) VALUES($1,$2,'recovery',now()+interval '5 minutes','recovery',$3,now())`, recovery, member, ws)
	if err := d.MigrateTo(ctx, 157); err != nil {
		t.Fatal(err)
	}
	at := func(id uuid.UUID) *time.Time {
		t.Helper()
		// A plain read: the generated session row has the columns of later migrations.
		var got *time.Time
		if err := d.Pool.QueryRow(ctx, "SELECT local_authenticated_at FROM sessions WHERE id = $1", id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := at(legacy); got == nil || !got.Equal(opened) {
		t.Fatalf("legacy session: %v, want its created_at %v", got, opened)
	}
	if got := at(recorded); got == nil || !got.Equal(signedIn) {
		t.Fatalf("recorded sign-in changed: %v, want %v", got, signedIn)
	}
	for name, id := range map[string]uuid.UUID{"revoked": revoked, "expired": expired, "guest": guestS, "bot": botS, "no password": nopassS, "mcp": mcp, "recovery": recovery} {
		if got := at(id); got != nil {
			t.Fatalf("%s session gained a local authentication time %v", name, got)
		}
	}
	p, err := newProvider(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = p.DownTo(ctx, 156); err != nil {
		t.Fatal(err)
	}
	if got := at(legacy); got == nil || !got.Equal(opened) {
		t.Fatalf("down lost the backfill: %v", got)
	}
	if err = d.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
}
