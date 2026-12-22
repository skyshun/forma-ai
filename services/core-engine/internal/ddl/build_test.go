package ddl

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
)

func customer(t *testing.T) registry.Snapshot {
	t.Helper()
	raw, err := os.ReadFile("../../../../examples/schemas/customer/data.json")
	if err != nil {
		t.Fatal(err)
	}
	var s registry.Snapshot
	if err = json.Unmarshal(raw, &s.Data); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestBuildCustomer(t *testing.T) {
	s := customer(t)
	plan, err := Build(registry.Snapshot{}, s)
	if err != nil {
		t.Fatal(err)
	}
	again, err := Build(registry.Snapshot{}, s)
	if err != nil || !slices.Equal(plan, again) {
		t.Fatal("plan is not deterministic", err)
	}
	sql := strings.Join(plan, "\n")
	for _, part := range []string{
		`CREATE TABLE "app_data"."customers"`, `"id" text DEFAULT gen_random_uuid()::text`, "PRIMARY KEY",
		`"phone" text NOT NULL`, `CREATE UNIQUE INDEX`, `ON "app_data"."customers" ("phone")`,
		`"status" text NOT NULL DEFAULT E'lead'`, `"status" IN (E'lead', E'active', E'paused', E'churned')`,
		`"updated_at" timestamptz NOT NULL DEFAULT now()`, `"deleted_at" timestamptz`, `"row_version" bigint NOT NULL DEFAULT 1`,
		`CREATE INDEX "idx_customers_status_created" ON "app_data"."customers" ("status", "created_at")`,
	} {
		if !strings.Contains(sql, part) {
			t.Errorf("missing SQL: %s", part)
		}
	}
	temp, err := build(registry.Snapshot{}, s, "pg_temp")
	if err != nil || !strings.HasPrefix(temp[0], "CREATE TEMP TABLE") || strings.Contains(strings.Join(temp, " "), "app_data") {
		t.Fatal("preview must stay in pg_temp", err)
	}
}

func TestOnlyAdditiveChanges(t *testing.T) {
	current := customer(t)
	target := customer(t)
	fields := target.Data["fields"].([]any)
	fields[3].(map[string]any)["deprecatedAt"] = "2026-01-01T00:00:00Z"
	plan, err := Build(current, target)
	if err != nil || len(plan) != 0 {
		t.Fatal("deprecation must not emit SQL", plan, err)
	}
	extra := map[string]any{"name": "note", "type": "text"}
	target.Data["fields"] = append(fields, extra)
	plan, err = Build(current, target)
	if err != nil || !slices.Equal(plan, []string{`ALTER TABLE "app_data"."customers" ADD COLUMN "note" text`}) {
		t.Fatal(plan, err)
	}
	if _, err = Build(target, current); err == nil {
		t.Fatal("destructive rollback accepted")
	}
	extra["defaultValue"] = "not nullable"
	if _, err = Build(current, target); err == nil {
		t.Fatal("defaulted addition accepted")
	}
	delete(extra, "defaultValue")
	fields[3].(map[string]any)["type"] = "boolean"
	if _, err = Build(current, target); err == nil {
		t.Fatal("type change accepted")
	}
}

func TestDDLBoundary(t *testing.T) {
	for _, attack := range []string{"sys_bad", "pg_bad", "a;drop table x", "a\x00b", strings.Repeat("a", 64)} {
		s := customer(t)
		s.Data["resource"] = attack
		if _, err := Build(registry.Snapshot{}, s); err == nil {
			t.Fatal("invalid resource accepted")
		}
	}
	for _, key := range []string{"type", "name"} {
		s := customer(t)
		s.Data["fields"].([]any)[1].(map[string]any)[key] = `text); DROP TABLE evil; --`
		if _, err := Build(registry.Snapshot{}, s); err == nil {
			t.Fatal("invalid field accepted", key)
		}
	}
	if _, err := literal("x\x00y"); err == nil {
		t.Fatal("NUL accepted")
	}
	if got, err := literal(`a\';--`); err != nil || got != `E'a\\'';--'` {
		t.Fatal("incorrect string escaping", got, err)
	}
}
