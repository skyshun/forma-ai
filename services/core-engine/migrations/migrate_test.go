package migrations

import (
	"context"
	"strings"
	"testing"

	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
	"github.com/jackc/pgx/v5"
)

func TestManifest(t *testing.T) {
	steps, err := manifest()
	if err != nil || len(steps) < 2 {
		t.Fatal(steps, err)
	}
	for _, s := range steps {
		if len(s.digest) != 64 {
			t.Fatal(s.name)
		}
	}
}

func exec(t *testing.T, conn *pgx.Conn, sql string) {
	t.Helper()
	if _, err := conn.Exec(t.Context(), sql); err != nil {
		t.Fatal(err)
	}
}

func TestFreshAndConcurrent(t *testing.T) {
	db := testdb.New(t)
	second, err := pgx.ConnectConfig(t.Context(), db.Config())
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close(context.Background())
	result := make(chan error, 1)
	go func() { result <- Run(t.Context(), second) }()
	first := Run(t.Context(), db)
	if other := <-result; first != nil || other != nil {
		t.Fatal(first, other)
	}
	if err = Ready(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	exec(t, db, "SET ROLE forma_core")
	if err = Ready(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(t.Context(), "DELETE FROM forma_sys.schema_migrations"); err == nil {
		t.Fatal("runtime can edit history")
	}
	exec(t, db, "RESET ROLE; UPDATE forma_sys.schema_migrations SET checksum='changed' WHERE version=1")
	if Run(t.Context(), db) == nil || Ready(t.Context(), db) == nil {
		t.Fatal("checksum mismatch ignored")
	}
}

func legacy(t *testing.T) *pgx.Conn {
	db := testdb.New(t)
	steps, err := manifest()
	if err != nil {
		t.Fatal(err)
	}
	exec(t, db, steps[0].sql)
	exec(t, db, `INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name) VALUES('west','test@example.org','test','Test');
 INSERT INTO forma_sys.sys_roles(workspace_id,code,name) VALUES ('west','reader','Reader');
 INSERT INTO forma_sys.sys_user_roles SELECT u.id,r.id FROM forma_sys.sys_users u CROSS JOIN forma_sys.sys_roles r`)
	return db
}

func TestLegacyAndRepeat(t *testing.T) {
	db := legacy(t)
	for range 2 {
		if err := Run(t.Context(), db); err != nil {
			t.Fatal(err)
		}
	}
	var workspace string
	if err := db.QueryRow(t.Context(), "SELECT workspace_id FROM forma_sys.sys_user_roles").Scan(&workspace); err != nil || workspace != "west" {
		t.Fatal(workspace, err)
	}
	if _, err := db.Exec(t.Context(), "UPDATE forma_sys.sys_user_roles SET workspace_id='east'"); err == nil {
		t.Fatal("invalid membership accepted")
	}
	exec(t, db, "DELETE FROM forma_sys.sys_roles")
	var count int
	if err := db.QueryRow(t.Context(), "SELECT count(*) FROM forma_sys.sys_user_roles").Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
}

func TestMigrationRollback(t *testing.T) {
	db := legacy(t)
	exec(t, db, "UPDATE forma_sys.sys_roles SET workspace_id='east'")
	if err := Run(t.Context(), db); err == nil || !strings.Contains(err.Error(), "user_id=") {
		t.Fatal(err)
	}
	var intact bool
	if err := db.QueryRow(t.Context(), `SELECT to_regclass('forma_sys.schema_migrations') IS NULL
 AND NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='forma_sys' AND table_name='sys_user_roles' AND column_name='workspace_id')
 AND (SELECT count(*) FROM forma_sys.sys_user_roles)=1`).Scan(&intact); err != nil || !intact {
		t.Fatal("partial migration", err)
	}
	exec(t, db, "UPDATE forma_sys.sys_roles SET workspace_id='west'; ALTER TABLE forma_sys.sys_schemas DROP COLUMN display_name")
	if err := Run(t.Context(), db); err == nil || !strings.Contains(err.Error(), "baseline mismatch") {
		t.Fatal("ignored drift", err)
	}
}
