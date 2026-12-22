package ddl

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"strings"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
)

type table struct {
	Resource string
	Fields   []field
	Indexes  []index
}

type field struct {
	Name, Type           string
	DefaultValue         any
	Index, SystemManaged bool
	Validation           struct {
		Required, Unique               bool
		Min, Max, MinLength, MaxLength *float64
		EnumOptions                    []struct{ Value string }
	}
}

type index struct {
	Name    string
	Columns []string
	Unique  bool
}

var identifier = regexp.MustCompile("^[a-z][a-z0-9_]{1,62}$")

func validName(name string) bool {
	return identifier.MatchString(name) && !strings.HasPrefix(name, "pg_") && !strings.HasPrefix(name, "sys_")
}

func quote(name string) string { return pgx.Identifier{name}.Sanitize() }

func (t table) relation(schema string) string {
	return pgx.Identifier{schema, t.Resource}.Sanitize()
}

// Reserve a private namespace for generated indexes and constraints. User
// identifiers cannot start with "_". The hash keeps names below PG's limit.
func generated(kind, resource, field string) string {
	h := sha256.Sum256([]byte(resource + "." + field))
	return fmt.Sprintf("_forma_%s_%x", kind, h[:12])
}

// Snapshots are validated by Registry. At the DDL boundary, also check every
// identifier and SQL type independently of the JSON validation path.
func physical(s registry.Snapshot) (table, error) {
	var t table
	b, err := json.Marshal(s.Data)
	if err != nil {
		return t, err
	}
	if err := json.Unmarshal(b, &t); err != nil {
		return t, err
	}
	if !validName(t.Resource) {
		return t, fmt.Errorf("invalid resource")
	}
	seen := map[string]bool{"row_version": true, "deleted_at": true, "updated_at": true}
	for _, f := range t.Fields {
		if !validName(f.Name) || seen[f.Name] || f.sqlType() == "" {
			return t, fmt.Errorf("invalid column %q", f.Name)
		}
		seen[f.Name] = true
		if (f.Name == "id" || f.Name == "created_at") != f.SystemManaged {
			return t, fmt.Errorf("invalid system column %s", f.Name)
		}
	}
	if !seen["id"] || !seen["created_at"] {
		return t, fmt.Errorf("missing system columns")
	}
	names := map[string]bool{t.Resource: true}
	for _, idx := range t.Indexes {
		if !validName(idx.Name) || names[idx.Name] || len(idx.Columns) == 0 {
			return t, fmt.Errorf("invalid index %q", idx.Name)
		}
		names[idx.Name] = true
		for _, col := range idx.Columns {
			if !seen[col] {
				return t, fmt.Errorf("invalid indexed column %q", col)
			}
		}
	}
	return t, nil
}

// Build emits complete single statements, in deterministic order, from a
// validated snapshot. No SQL or expression snippets come from a proposal.
func Build(current, target registry.Snapshot) ([]string, error) {
	return build(current, target, "app_data")
}

func build(current, target registry.Snapshot, schema string) ([]string, error) {
	t, err := physical(target)
	if err != nil {
		return nil, err
	}
	relation := t.relation(schema)
	plan := []string{}
	if current.Data != nil {
		old, err := physical(current)
		if err != nil {
			return nil, err
		}
		if old.Resource != t.Resource || !reflect.DeepEqual(old.Indexes, t.Indexes) || len(t.Fields) < len(old.Fields) ||
			!reflect.DeepEqual(old.Fields, t.Fields[:len(old.Fields)]) {
			return nil, fmt.Errorf("unsupported physical schema change")
		}
		for _, f := range t.Fields[len(old.Fields):] {
			if f.Index || f.Validation.Required || f.Validation.Unique || f.DefaultValue != nil || f.SystemManaged {
				return nil, fmt.Errorf("unsafe addition: %s", f.Name)
			}
			column, err := f.definition(t.Resource)
			if err != nil {
				return nil, err
			}
			plan = append(plan, "ALTER TABLE "+relation+" ADD COLUMN "+column)
		}
		return plan, nil
	}
	var cols []string
	for _, f := range t.Fields {
		column, err := f.definition(t.Resource)
		if err != nil {
			return nil, err
		}
		cols = append(cols, column)
	}
	cols = append(cols, `"updated_at" timestamptz NOT NULL DEFAULT now()`, `"deleted_at" timestamptz`, `"row_version" bigint NOT NULL DEFAULT 1`)
	create := "CREATE TABLE "
	if schema == "pg_temp" {
		create = "CREATE TEMP TABLE "
	}
	plan = append(plan, create+relation+" ("+strings.Join(cols, ", ")+")")
	for _, idx := range t.indexes() {
		stmt := "CREATE INDEX "
		if idx.Unique {
			stmt = "CREATE UNIQUE INDEX "
		}
		keys := make([]string, len(idx.Columns))
		for i, key := range idx.Columns {
			keys[i] = quote(key)
		}
		plan = append(plan, stmt+quote(idx.Name)+" ON "+relation+" ("+strings.Join(keys, ", ")+")")
	}
	return plan, nil
}

func (t table) indexes() []index {
	var out []index
	for _, f := range t.Fields {
		if f.Name != "id" && (f.Index || f.Validation.Unique) {
			out = append(out, index{generated("idx", t.Resource, f.Name), []string{f.Name}, f.Validation.Unique})
		}
	}
	return append(out, t.Indexes...)
}
