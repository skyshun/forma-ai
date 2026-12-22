package crud

import (
	"regexp"
	"slices"
	"strings"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func queryFixture() (map[string]map[string]any, map[string]any) {
	readable := map[string]map[string]any{}
	var filters, columns []any
	for _, item := range []struct{ name, typ, op string }{
		{"id", "text", "eq"}, {"company", "text", "ilike"}, {"company", "text", "in"},
		{"amount", "decimal", "gte_lte"}, {"birthday", "date", "date_range"},
		{"phone", "text", "eq"},
	} {
		if item.name != "phone" {
			readable[item.name] = map[string]any{"name": item.name, "type": item.typ, "validation": map[string]any{}}
		}
		filters = append(filters, map[string]any{"field": item.name, "operator": item.op})
		columns = append(columns, map[string]any{"field": item.name, "sortable": item.name != "birthday"})
	}
	return readable, map[string]any{
		"filters": filters, "columns": columns,
		"defaultSort": map[string]any{"field": "amount", "direction": "desc"},
	}
}

func TestListQueryConditions(t *testing.T) {
	readable, view := queryFixture()
	raw := `[
		{"field":"company","operator":"ilike","value":"x%_\\' OR TRUE --"},
		{"field":"company","operator":"in","value":["A","B"]},
		{"field":"amount","operator":"gte_lte","value":["0.0000000000000001","10"]},
		{"field":"birthday","operator":"date_range","value":[null,"2026-12-21"]},
		{"field":"id","operator":"eq","value":"one"}
	]`
	where, order, args, err := listQuery(&pb.ListRecordsRequest{FiltersJson: []byte(raw)}, readable, view)
	if err != nil {
		t.Fatal(err)
	}
	want := []any{`%x\%\_\\' OR TRUE --%`, "A", "B", "0.0000000000000001", "10", "2026-12-21", "one"}
	if !slices.Equal(args, want) || strings.Contains(where, "OR TRUE") {
		t.Fatalf("expected literal, bound values, got %s %v", where, args)
	}
	params := regexp.MustCompile(`\$[0-9]+`).FindAllString(where, -1)
	if strings.Join(params, ",") != "$1,$2,$3,$4,$5,$6,$7" {
		t.Fatalf("incorrect parameter order: %s", where)
	}
	for _, predicate := range []string{
		`WHERE "deleted_at" IS NULL`, `"company" ILIKE $1`, `ESCAPE E'\\'`, `"company" IN ($2`,
		`"amount" >= $4`, `"amount" <= $5`, `"birthday" <= $6`, `"id" = $7`,
	} {
		if !strings.Contains(where, predicate) {
			t.Errorf("missing %s in %s", predicate, where)
		}
	}
	if order != `ORDER BY src."amount" DESC, src."id" ASC` {
		t.Fatal(order)
	}
}

func TestListQuerySorting(t *testing.T) {
	readable, view := queryFixture()
	delete(readable, "amount")
	for _, tc := range []struct{ field, dir, want string }{
		{"", "", `ORDER BY src."id" ASC`},
		{"id", "desc", `ORDER BY src."id" DESC`},
		{"company", "", `ORDER BY src."company" ASC, src."id" ASC`},
		{"company", "DESC", `ORDER BY src."company" DESC, src."id" ASC`},
		{"company", "asc; --", ""}, {"", "desc", ""}, {"birthday", "asc", ""},
		{"phone", "asc", ""}, {"unknown", "asc", ""}, {`company" ASC --`, "asc", ""},
	} {
		where, order, args, err := listQuery(&pb.ListRecordsRequest{SortField: tc.field, SortDir: tc.dir}, readable, view)
		if tc.want == "" {
			if status.Code(err) != codes.InvalidArgument {
				t.Errorf("expected rejection for %v, got %v", tc, err)
			}
		} else if err != nil || order != tc.want || where != `WHERE "deleted_at" IS NULL` || len(args) != 0 {
			t.Errorf("unexpected list query for %v: %s %s %v %v", tc, where, order, args, err)
		}
	}
}

func TestListQueryRejectsFilters(t *testing.T) {
	readable, view := queryFixture()
	for _, raw := range []string{
		`null`, `{}`, `[null]`, `[] []`,
		`[{"field":"id","operator":"eq"}]`,
		`[{"field":"phone","operator":"eq","value":"hidden"}]`,
		`[{"field":"company","operator":"eq","value":"not configured"}]`,
		`[{"field":"id","operator":"eq","value":"abc","extra":true}]`,
		`[{"field":"id","operator":"eq","value":null}]`,
		`[{"field":"company","operator":"ilike","value":12}]`,
		`[{"field":"company","operator":"in","value":[]}]`,
		`[{"field":"company","operator":"in","value":["a",null]}]`,
		`[{"field":"amount","operator":"gte_lte","value":[null,null]}]`,
		`[{"field":"amount","operator":"gte_lte","value":["10"]}]`,
		`[{"field":"birthday","operator":"date_range","value":["2026-02-29",null]}]`,
		`[{"field":"company","operator":"in","value":[` + strings.Repeat(`"a",`, 100) + `"a"]}]`,
		`[` + strings.Repeat(`{"field":"id","operator":"eq","value":"one"},`, 20) + `{"field":"id","operator":"eq","value":"two"}]`,
	} {
		_, _, _, err := listQuery(&pb.ListRecordsRequest{FiltersJson: []byte(raw)}, readable, view)
		if status.Code(err) != codes.InvalidArgument {
			t.Errorf("expected invalid argument for %s, got %v", raw, err)
		}
	}
}
