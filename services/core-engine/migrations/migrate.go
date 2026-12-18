// Package migrations manages the system schema only. Business DDL uses proposals.
package migrations

import (
	"context"
	"crypto/sha256"
	"embed"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
)

//go:embed *.sql
var scripts embed.FS

type step struct{ name, sql, digest string }

var manifest = sync.OnceValues(loadManifest)

func loadManifest() ([]step, error) {
	entries, err := scripts.ReadDir(".")
	if err != nil {
		return nil, err
	}
	steps := make([]step, 0, len(entries))
	for i, e := range entries {
		if !strings.HasPrefix(e.Name(), fmt.Sprintf("%04d_", i+1)) {
			return nil, fmt.Errorf("non-sequential migration %s", e.Name())
		}
		b, err := scripts.ReadFile(e.Name())
		if err != nil {
			return nil, err
		}
		sql := strings.ReplaceAll(string(b), "\r\n", "\n")
		steps = append(steps, step{e.Name(), sql, fmt.Sprintf("%x", sha256.Sum256([]byte(sql)))})
	}
	return steps, nil
}

const historySQL = `SELECT version, filename, checksum FROM forma_sys.schema_migrations ORDER BY version`

func applied(rows pgx.Rows, steps []step) (int, error) {
	defer rows.Close()
	n := 0
	for rows.Next() {
		var version int
		var name, digest string
		if err := rows.Scan(&version, &name, &digest); err != nil {
			return 0, err
		}
		if n >= len(steps) || version != n+1 || name != steps[n].name || digest != steps[n].digest {
			return 0, fmt.Errorf("unexpected version or checksum at migration %d", version)
		}
		n++
	}
	return n, rows.Err()
}

type Queryer interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// Ready verifies every recorded digest without requiring schema-owner privileges.
func Ready(ctx context.Context, db Queryer) error {
	steps, err := manifest()
	if err != nil {
		return err
	}
	rows, err := db.Query(ctx, historySQL)
	if err != nil {
		return err
	}
	n, err := applied(rows, steps)
	if err != nil {
		return err
	}
	if n != len(steps) {
		return errors.New("pending system migrations")
	}
	return nil
}

// Run serializes concurrent deploys and commits the entire pending batch atomically.
func Run(ctx context.Context, conn *pgx.Conn) error {
	steps, err := manifest()
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout='3s';
   SET LOCAL statement_timeout='15s';
   SELECT pg_advisory_xact_lock(hashtextextended('forma:system_migrations',0));
   CREATE TABLE IF NOT EXISTS forma_sys.schema_migrations (
     version integer PRIMARY KEY, filename text NOT NULL UNIQUE,
     checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());
   REVOKE ALL ON forma_sys.schema_migrations FROM forma_core, PUBLIC;
   GRANT SELECT ON forma_sys.schema_migrations TO forma_core`); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, historySQL)
		if err != nil {
			return err
		}
		n, err := applied(rows, steps)
		if err != nil {
			return err
		}
		for i := n; i < len(steps); i++ {
			s := steps[i]
			legacy := false
			if i == 0 {
				legacy, err = verifyBaseline(ctx, tx, s.sql)
				if err != nil {
					return err
				}
			}
			if !legacy {
				if _, err = tx.Exec(ctx, s.sql); err != nil {
					return fmt.Errorf("%s: %w", s.name, err)
				}
			}
			if _, err = tx.Exec(ctx, `INSERT INTO forma_sys.schema_migrations(version,filename,checksum) VALUES($1,$2,$3)`, i+1, s.name, s.digest); err != nil {
				return err
			}
		}
		return nil
	})
}
