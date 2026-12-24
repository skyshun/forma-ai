package readquery

import (
	"strings"
	"testing"

	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func sampleData() map[string]any {
	return map[string]any{
		"resource":   "orders",
		"softDelete": true,
		"fields": []any{
			map[string]any{"name": "id", "label": "ID", "type": "text", "systemManaged": true},
			map[string]any{"name": "order_no", "label": "订单号", "type": "text"},
			map[string]any{"name": "amount", "label": "金额", "type": "decimal"},
			map[string]any{"name": "quantity", "label": "数量", "type": "integer"},
			map[string]any{"name": "order_date", "label": "下单日期", "type": "date"},
			map[string]any{"name": "created_at", "label": "创建时间", "type": "datetime", "systemManaged": true},
			map[string]any{"name": "status", "label": "状态", "type": "enum", "validation": map[string]any{
				"enumOptions": []any{
					map[string]any{"value": "pending", "label": "待支付"},
					map[string]any{"value": "paid", "label": "已支付"},
				},
			}},
			map[string]any{"name": "notes", "label": "备注", "type": "longtext"},
			map[string]any{"name": "meta", "label": "扩展", "type": "json"},
			map[string]any{"name": "phone", "label": "联系电话", "type": "text", "permissionKey": "orders.phone"},
			map[string]any{"name": "legacy", "label": "旧字段", "type": "text", "deprecatedAt": "2026-12-01T00:00:00Z"},
		},
	}
}

func queryPrincipal(perms ...string) gateway.Principal {
	return gateway.Principal{Service: "ai", Scope: "query", Permissions: perms}
}

func TestCompileDetailPlan(t *testing.T) {
	p := queryPrincipal("app:orders:read")
	raw := []byte(`{
		"select": ["order_no", "amount", "order_date", "status"],
		"filters": [
			{"field": "status", "operator": "eq", "value": "paid"},
			{"field": "amount", "operator": "between", "value": [100.5, "2500.00"]},
			{"field": "order_no", "operator": "ilike", "value": "ORD_100%"},
			{"field": "notes", "operator": "is_null"}
		],
		"sort": [{"field": "amount", "direction": "desc"}],
		"limit": 25
	}`)
	compiled, err := compilePlan("orders", sampleData(), p, raw)
	if err != nil {
		t.Fatal(err)
	}
	if compiled.limit != 25 || len(compiled.columns) != 4 {
		t.Fatalf("unexpected compiled metadata: %+v", compiled)
	}
	for _, want := range []string{
		`FROM "app_data"."orders" AS src`,
		`src."deleted_at" IS NULL`,
		`src."amount"::text AS "amount"`,
		`to_char(src."order_date", 'YYYY-MM-DD') AS "order_date"`,
		`ILIKE $4::text::text ESCAPE E'\\'`,
		`ORDER BY src."amount" DESC, src."id" ASC`,
		`LIMIT $5`,
	} {
		if !strings.Contains(compiled.sql, want) {
			t.Fatalf("expected SQL to contain %q:\n%s", want, compiled.sql)
		}
	}
	if strings.Contains(compiled.sql, "ORD_100") || strings.Contains(compiled.sql, "2500.00") {
		t.Fatalf("filter literals leaked into SQL: %s", compiled.sql)
	}
	if got := compiled.args[3]; got != `%ORD\_100\%%` {
		t.Fatalf("expected escaped ilike pattern, got %v", got)
	}
	if got := compiled.args[len(compiled.args)-1]; got != int64(26) {
		t.Fatalf("expected limit+1 arg 26, got %v", got)
	}
}

func TestCompileAggregatePlan(t *testing.T) {
	p := queryPrincipal("app:orders:read")
	raw := []byte(`{
		"groupBy": ["status"],
		"metrics": [
			{"op": "count", "field": "*", "alias": "order_count", "label": "订单数"},
			{"op": "sum", "field": "amount", "alias": "total_amount", "label": "总金额"},
			{"op": "avg", "field": "amount", "alias": "avg_amount"}
		],
		"sort": [{"field": "total_amount", "direction": "desc"}]
	}`)
	compiled, err := compilePlan("orders", sampleData(), p, raw)
	if err != nil {
		t.Fatal(err)
	}
	if compiled.limit != DefaultLimit || len(compiled.columns) != 4 {
		t.Fatalf("unexpected aggregate metadata: %+v", compiled)
	}
	if compiled.columns[1].Type != "integer" || compiled.columns[2].Type != "decimal" || compiled.columns[3].Type != "decimal" {
		t.Fatalf("unexpected column types: %+v", compiled.columns)
	}
	for _, want := range []string{
		`COUNT(*) AS "order_count"`,
		`SUM(src."amount")::text AS "total_amount"`,
		`trim_scale(round(AVG(src."amount")::numeric, 6))::text AS "avg_amount"`,
		`GROUP BY src."status"`,
		`ORDER BY SUM(src."amount") DESC, src."status" ASC`,
	} {
		if !strings.Contains(compiled.sql, want) {
			t.Fatalf("expected SQL to contain %q:\n%s", want, compiled.sql)
		}
	}
}

func TestCompilePermissionDeniedPrecedesSemanticErrors(t *testing.T) {
	reader := queryPrincipal("app:orders:read")
	cases := []string{
		`{"select": ["phone"]}`,
		`{"select": ["order_no"], "filters": [{"field": "phone", "operator": "eq", "value": "139"}]}`,
		`{"groupBy": ["phone"], "metrics": [{"op": "count", "field": "*", "alias": "cnt"}]}`,
		`{"metrics": [{"op": "sum", "field": "phone", "alias": "bad"}], "limit": 999}`,
		`{"select": ["order_no"], "sort": [{"field": "phone", "direction": "asc"}]}`,
	}
	for _, tc := range cases {
		_, err := compilePlan("orders", sampleData(), reader, []byte(tc))
		if status.Code(err) != codes.PermissionDenied {
			t.Fatalf("plan %s: expected PermissionDenied, got %v", tc, err)
		}
	}
	withGrant := queryPrincipal("app:orders:read", "field:orders.phone:read")
	if _, err := compilePlan("orders", sampleData(), withGrant, []byte(`{"select": ["phone"]}`)); err != nil {
		t.Fatalf("expected granted phone query to compile, got %v", err)
	}
}

func TestCompileSemanticRejections(t *testing.T) {
	p := queryPrincipal("app:orders:read")
	bad := []string{
		`{}`,
		`{"select": ["order_no"], "unknownKey": 1}`,
		`{"select": ["order_no"], "select": ["status"]}`,
		`{"select": ["nonexistent"]}`,
		`{"select": ["legacy"]}`,
		`{"select": ["order_no"], "limit": 501}`,
		`{"select": ["order_no"], "limit": 0}`,
		`{"groupBy": ["status"]}`,
		`{"select": ["order_no"], "groupBy": ["status"], "metrics": [{"op": "count", "field": "*", "alias": "cnt"}]}`,
		`{"groupBy": ["notes"], "metrics": [{"op": "count", "field": "*", "alias": "cnt"}]}`,
		`{"metrics": [{"op": "sum", "field": "order_no", "alias": "bad"}]}`,
		`{"metrics": [{"op": "min", "field": "status", "alias": "bad"}]}`,
		`{"metrics": [{"op": "count", "field": "*", "alias": "sys_cnt"}]}`,
		`{"groupBy": ["status"], "metrics": [{"op": "count", "field": "*", "alias": "status"}]}`,
		`{"select": ["order_no"], "filters": [{"field": "status", "operator": "eq", "value": "invalid_status"}]}`,
		`{"select": ["order_no"], "filters": [{"field": "meta", "operator": "eq", "value": "{}"}]}`,
		`{"select": ["order_no"], "filters": [{"field": "status", "operator": "gt", "value": "paid"}]}`,
		`{"select": ["order_no"], "filters": [{"field": "quantity", "operator": "ilike", "value": "1"}]}`,
		`{"select": ["order_no"], "sort": [{"field": "meta", "direction": "asc"}]}`,
		`{"groupBy": ["status"], "metrics": [{"op": "count", "field": "*", "alias": "cnt"}], "sort": [{"field": "order_no", "direction": "asc"}]}`,
	}
	for _, tc := range bad {
		_, err := compilePlan("orders", sampleData(), p, []byte(tc))
		if status.Code(err) != codes.InvalidArgument {
			t.Fatalf("plan %s: expected InvalidArgument, got %v", tc, err)
		}
	}
}
