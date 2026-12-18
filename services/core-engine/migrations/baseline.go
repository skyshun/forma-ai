package migrations

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Build a reference copy from the immutable 0001 inside a savepoint. Never
// silently adopt a partially initialized database via CREATE IF NOT EXISTS.
func verifyBaseline(ctx context.Context, tx pgx.Tx, sql string) (bool, error) {
	var existing bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
 SELECT FROM pg_class WHERE relnamespace='forma_sys'::regnamespace
 AND relname LIKE 'sys\_%' AND relkind IN ('r','p','v','m','f'))`).Scan(&existing); err != nil || !existing {
		return false, err
	}

	preview, err := tx.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer preview.Rollback(ctx)
	if _, err = preview.Exec(ctx, "CREATE SCHEMA forma_reference"); err != nil {
		return false, err
	}
	if _, err = preview.Exec(ctx, strings.ReplaceAll(sql, "forma_sys.", "forma_reference.")); err != nil {
		return false, err
	}
	// Compare column types/defaults, keys, checks and indexes in both directions.
	const mismatch = `WITH shapes AS (
 SELECT n.nspname AS ns,c.relname AS tbl, a.attname AS item,
 concat_ws(':',format_type(a.atttypid,a.atttypmod),a.attnotnull,
   replace(pg_get_expr(d.adbin,d.adrelid),n.nspname||'.','')) AS definition
 FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
 JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
 LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
 WHERE n.nspname IN ('forma_reference','forma_sys') AND c.relkind='r'
 UNION ALL
 SELECT n.nspname,c.relname,k.conname,replace(pg_get_constraintdef(k.oid),n.nspname||'.','')
 FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname IN ('forma_reference','forma_sys')
 UNION ALL
 SELECT schemaname,tablename,indexname,replace(indexdef,schemaname||'.','')
 FROM pg_indexes WHERE schemaname IN ('forma_reference','forma_sys')
 )
 SELECT coalesce((SELECT tbl||'.'||item FROM shapes WHERE tbl LIKE 'sys\_%'
 GROUP BY tbl,item,definition HAVING count(DISTINCT ns)<>2 LIMIT 1),'')`
	var diff string
	if err = preview.QueryRow(ctx, mismatch).Scan(&diff); err != nil {
		return false, err
	}
	if diff != "" {
		return false, fmt.Errorf("0001 baseline mismatch: %s", diff)
	}
	if err = preview.Rollback(ctx); err != nil {
		return false, err
	}
	return true, nil
}
