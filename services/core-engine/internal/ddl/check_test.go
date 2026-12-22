package ddl

import (
	"strings"
	"testing"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
)

func TestCheckIndexDrift(t *testing.T) {
	db := testdb.New(t)
	s := customer(t)
	s.Data["indexes"] = []any{map[string]any{"name": "idx_company", "columns": []any{"company"}, "unique": true}}
	plan, err := Build(registry.Snapshot{}, s)
	if err != nil {
		t.Fatal(err)
	}
	exec := func(sql string) {
		t.Helper()
		if _, err := db.Exec(t.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}
	for _, stmt := range plan {
		exec(stmt)
	}
	if err := Check(t.Context(), db, s, s); err != nil {
		t.Fatal(err)
	}
	for _, keys := range []string{"(company) NULLS NOT DISTINCT", "(company DESC)", "(company text_pattern_ops)", `(company COLLATE "C")`} {
		exec("DROP INDEX app_data.idx_company")
		exec("CREATE UNIQUE INDEX idx_company ON app_data.customers " + keys)
		if err := Check(t.Context(), db, s, s); err == nil || !strings.Contains(err.Error(), "index mismatch: idx_company") {
			t.Errorf("expected index drift for %s, got %v", keys, err)
		}
	}
}
