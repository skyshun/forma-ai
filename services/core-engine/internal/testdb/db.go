// Package testdb creates disposable databases for Core integration tests.
package testdb

import (
	"context"
	"crypto/rand"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func exec(t *testing.T, conn *pgx.Conn, sql string) {
	t.Helper()
	if _, err := conn.Exec(t.Context(), sql); err != nil {
		t.Fatal(err)
	}
}

// Always create our own database, never run migrations against the supplied DSN.
func New(t *testing.T) *pgx.Conn {
	t.Helper()
	url := os.Getenv("FORMA_TEST_ADMIN_URL")
	if url == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL for isolated PostgreSQL integration tests")
	}
	admin, err := pgx.Connect(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	// Separate go test processes can observe the same clock tick on Windows.
	name := "forma_migration_test_" + strings.ToLower(rand.Text())
	exec(t, admin, "CREATE DATABASE "+name)
	t.Cleanup(func() {
		defer admin.Close(context.Background())
		if _, err := admin.Exec(context.Background(), "DROP DATABASE "+name); err != nil {
			t.Error(err)
		}
	})
	cfg := admin.Config()
	cfg.Database = name
	db, err := pgx.ConnectConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close(context.Background()) })
	exec(t, db, `CREATE SCHEMA forma_sys; CREATE SCHEMA app_data AUTHORIZATION forma_core;
 GRANT USAGE ON SCHEMA forma_sys TO forma_core;
 ALTER DEFAULT PRIVILEGES IN SCHEMA forma_sys GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO forma_core;
 ALTER DEFAULT PRIVILEGES IN SCHEMA forma_sys GRANT USAGE, SELECT ON SEQUENCES TO forma_core;
 GRANT USAGE ON SCHEMA app_data TO forma_readonly;
 ALTER DEFAULT PRIVILEGES FOR ROLE forma_core IN SCHEMA app_data GRANT SELECT ON TABLES TO forma_readonly`)
	return db
}
