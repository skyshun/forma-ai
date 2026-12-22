package ddl

import (
	"context"
	"fmt"
	"slices"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
)

type DB interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// Lock closes the race between the in-transaction catalog check and DDL.
func Lock(ctx context.Context, tx pgx.Tx, current registry.Snapshot) error {
	if current.Data == nil {
		return nil
	}
	t, err := physical(current)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "LOCK TABLE "+t.relation("app_data")+" IN SHARE UPDATE EXCLUSIVE MODE")
	return err
}

// Check reads only the production catalog. It must be repeated after Lock
// at confirmation, as the preview can become stale while awaiting approval.
func Check(ctx context.Context, db DB, current, target registry.Snapshot) error {
	if _, err := Build(current, target); err != nil {
		return err
	}
	if current.Data == nil {
		t, err := physical(target)
		if err != nil {
			return err
		}
		names := []string{t.Resource, generated("pk", t.Resource, "id")}
		for _, idx := range t.indexes() {
			names = append(names, idx.Name)
		}
		var conflict bool
		err = db.QueryRow(ctx, `SELECT EXISTS(
			SELECT FROM pg_catalog.pg_class
			WHERE relnamespace='app_data'::regnamespace AND relname=ANY($1::text[])
		)`, names).Scan(&conflict)
		if err != nil {
			return err
		}
		if conflict {
			return fmt.Errorf("table or index already exists")
		}
		return nil
	}
	t, err := physical(current)
	if err != nil {
		return err
	}
	var oid uint32
	err = db.QueryRow(ctx, `SELECT oid FROM pg_catalog.pg_class
		WHERE relnamespace='app_data'::regnamespace AND relname=$1
		AND relkind='r' AND relpersistence='p' AND NOT relispartition AND NOT relhassubclass`, t.Resource).Scan(&oid)
	if err != nil {
		return err
	}
	if err = t.checkColumns(ctx, db, oid); err != nil {
		return err
	}
	return t.checkIndexes(ctx, db, oid)
}

func (t table) checkColumns(ctx context.Context, db DB, oid uint32) error {
	type column struct {
		kind               string
		notNull, defaulted bool
	}
	cols := map[string]column{
		"updated_at":  {"timestamp with time zone", true, true},
		"deleted_at":  {"timestamp with time zone", false, false},
		"row_version": {"bigint", true, true},
	}
	for _, f := range t.Fields {
		kind := f.sqlType()
		if kind == "timestamptz" {
			kind = "timestamp with time zone"
		}
		cols[f.Name] = column{kind, f.SystemManaged || f.Validation.Required, f.SystemManaged || f.DefaultValue != nil}
	}
	rows, err := db.Query(ctx, `SELECT attname, pg_catalog.format_type(atttypid,atttypmod),
		attnotnull, atthasdef, attidentity='' AND attgenerated='' AND attcollation=typcollation
		FROM pg_catalog.pg_attribute JOIN pg_catalog.pg_type ON oid=atttypid
		WHERE attrelid=$1 AND attnum>0 AND NOT attisdropped`, oid)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var plain bool
		var c column
		if err = rows.Scan(&name, &c.kind, &c.notNull, &c.defaulted, &plain); err != nil {
			return err
		}
		if !plain || cols[name] != c {
			return fmt.Errorf("column mismatch: %s", name)
		}
		delete(cols, name)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if len(cols) != 0 {
		return fmt.Errorf("missing physical column")
	}
	return nil
}

func (t table) checkIndexes(ctx context.Context, db DB, oid uint32) error {
	pk := generated("pk", t.Resource, "id")
	indexes := map[string]index{pk: {pk, []string{"id"}, true}}
	for _, idx := range t.indexes() {
		indexes[idx.Name] = idx
	}
	// Build emits ordinary btree keys with the column's collation, default
	// operator class and sort order. Preserve the position of mismatched keys.
	rows, err := db.Query(ctx, `SELECT c.relname, i.indisprimary, i.indisunique,
		i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts=i.indnatts
		AND i.indimmediate AND NOT i.indnullsnotdistinct AND am.amname='btree',
		ARRAY(SELECT CASE WHEN op.opcdefault AND k.coll=a.attcollation AND k.opt=0 THEN a.attname::text ELSE '' END
			FROM unnest(i.indkey, i.indclass, i.indcollation, i.indoption) WITH ORDINALITY AS k(num,opclass,coll,opt,ord)
			JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
			JOIN pg_catalog.pg_opclass op ON op.oid=k.opclass
			ORDER BY k.ord)
		FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
		JOIN pg_catalog.pg_am am ON am.oid=c.relam WHERE i.indrelid=$1`, oid)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var primary, unique, valid bool
		var names []string
		if err = rows.Scan(&name, &primary, &unique, &valid, &names); err != nil {
			return err
		}
		idx, ok := indexes[name]
		if !ok || !valid || idx.Unique != unique || primary != (name == pk) || !slices.Equal(idx.Columns, names) {
			return fmt.Errorf("index mismatch: %s", name)
		}
		delete(indexes, name)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if len(indexes) > 0 {
		return fmt.Errorf("missing physical index")
	}
	var checks []string
	err = db.QueryRow(ctx, `SELECT ARRAY(SELECT conname::text FROM pg_catalog.pg_constraint
		WHERE conrelid=$1 AND contype<>'p' AND contype<>'n')`, oid).Scan(&checks)
	if err != nil {
		return err
	}
	var expected []string
	for _, f := range t.Fields {
		v := f.Validation
		if !f.SystemManaged && (f.Type == "enum" || v.Min != nil || v.Max != nil || v.MinLength != nil || v.MaxLength != nil) {
			expected = append(expected, generated("check", t.Resource, f.Name))
		}
	}
	slices.Sort(checks)
	slices.Sort(expected)
	if !slices.Equal(checks, expected) {
		return fmt.Errorf("constraint mismatch")
	}
	return nil
}
