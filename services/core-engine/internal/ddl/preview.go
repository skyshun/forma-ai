package ddl

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Compare PG's normalized defaults and checks, including their expressions.
// A constraint with the expected name but a different definition must fail.
type Expressions struct{ Before, After string }

func expressionHash(ctx context.Context, tx pgx.Tx, schema string, snap registry.Snapshot) (string, error) {
	if snap.Data == nil {
		return "", nil
	}
	var hash string
	err := tx.QueryRow(ctx, `SELECT encode(sha256(convert_to(jsonb_build_array(
	    (SELECT jsonb_agg(jsonb_build_array(a.attname, pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attname)
	     FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
	     WHERE d.adrelid=$1::text::regclass),
	    (SELECT jsonb_agg(jsonb_build_array(conname,convalidated,pg_get_constraintdef(oid)) ORDER BY conname)
	     FROM pg_constraint WHERE conrelid=$1::text::regclass AND contype='c')
	    )::text,'UTF8')), 'hex')`, pgx.Identifier{schema, snap.Data["resource"].(string)}.Sanitize()).Scan(&hash)
	return hash, err
}

func CheckExpressions(ctx context.Context, tx pgx.Tx, snap registry.Snapshot, expected string) error {
	got, err := expressionHash(ctx, tx, "app_data", snap)
	if err != nil {
		return err
	}
	if got != expected {
		return errors.New("defaults or checks differ from preview")
	}
	return nil
}

// Preview runs solely on the separately configured sandbox. A session-local
// relation also isolates concurrent previews of the same name. Never commit.
func Preview(ctx context.Context, sandbox *pgxpool.Pool, current, target registry.Snapshot, expressions *Expressions) error {
	if sandbox == nil {
		return errors.New("preview database unavailable")
	}
	plan, err := build(current, target, "pg_temp")
	if err != nil {
		return err
	}
	tx, err := sandbox.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = tx.Rollback(cleanup)
	}()
	for _, stmt := range []string{"SET LOCAL lock_timeout='3s'", "SET LOCAL statement_timeout='15s'", "SET LOCAL search_path=pg_catalog", "SET LOCAL TIME ZONE 'UTC'", "SET LOCAL DateStyle='ISO, YMD'", "SET LOCAL standard_conforming_strings=on"} {
		if _, err = tx.Exec(ctx, stmt); err != nil {
			return err
		}
	}
	exec := func(stmts []string) error {
		for _, stmt := range stmts {
			if _, err := tx.Exec(ctx, stmt); err != nil {
				return err
			}
		}
		return nil
	}
	seed := target
	if current.Data != nil {
		initial, err := build(registry.Snapshot{}, current, "pg_temp")
		if err != nil {
			return err
		}
		if err = exec(initial); err != nil {
			return err
		}
		seed = current
	} else {
		if err = exec(plan); err != nil {
			return err
		}
		plan = nil
	}
	t, err := physical(seed)
	if err != nil {
		return err
	}
	if err = t.insertSample(ctx, tx); err != nil {
		return err
	}
	expressions.Before, err = expressionHash(ctx, tx, "pg_temp", current)
	if err != nil {
		return err
	}
	if err = exec(plan); err != nil {
		return err
	}
	expressions.After, err = expressionHash(ctx, tx, "pg_temp", target)
	return err
}

// Exercise server defaults and required fields without reading business rows.
func (t table) insertSample(ctx context.Context, tx pgx.Tx) error {
	var cols, params []string
	var args []any
	for _, f := range t.Fields {
		if f.SystemManaged || !f.Validation.Required || f.DefaultValue != nil {
			continue
		}
		value, err := f.sample()
		if err != nil {
			return err
		}
		cols = append(cols, quote(f.Name))
		args = append(args, value)
		params = append(params, "$"+strconv.Itoa(len(args))+"::text::"+f.sqlType())
	}
	stmt := "INSERT INTO " + t.relation("pg_temp")
	if len(cols) > 0 {
		stmt += " (" + strings.Join(cols, ", ") + ") VALUES (" + strings.Join(params, ", ") + ")"
	} else {
		stmt += " DEFAULT VALUES"
	}
	_, err := tx.Exec(ctx, stmt, args...)
	return err
}

func (f field) sample() (string, error) {
	v := f.Validation
	switch f.Type {
	case "text", "longtext":
		length := 1
		if v.MinLength != nil && *v.MinLength > 1 {
			if *v.MinLength > 65536 {
				return "", fmt.Errorf("minimum length exceeds preview limit")
			}
			length = int(*v.MinLength)
		}
		return strings.Repeat("x", length), nil
	case "integer", "decimal":
		n := 0.0
		if v.Min != nil && *v.Min > 0 {
			n = *v.Min
			if f.Type == "integer" {
				n = math.Ceil(n)
			}
		} else if v.Max != nil && *v.Max < 0 {
			n = *v.Max
			if f.Type == "integer" {
				n = math.Floor(n)
			}
		}
		return strconv.FormatFloat(n, 'f', -1, 64), nil
	case "enum":
		return v.EnumOptions[0].Value, nil
	case "boolean":
		return "false", nil
	case "json":
		return "{}", nil
	case "date":
		return "2026-01-01", nil
	case "datetime":
		return "2026-01-01T00:00:00Z", nil
	}
	return "", fmt.Errorf("unsupported type")
}
