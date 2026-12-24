package gateway

import (
	"strings"
	"testing"
)

func TestFineFieldPoliciesAndMasking(t *testing.T) {
	p := Principal{
		UserID:      "u-1",
		WorkspaceID: "default",
		Service:     bff,
		Scope:       "human",
		Permissions: []string{"app:customers:read", "app:customers:create", "app:customers:update", "app:customers:export", "field:customers.phone:read", "field:customers.phone:write"},
		RoleGrants: []RoleGrant{
			{ID: "r-sales", Code: "sales", Permissions: []string{"app:customers:read", "app:customers:create", "app:customers:update", "app:customers:export", "field:customers.phone:read", "field:customers.phone:write"}},
		},
		FieldPolicies: []FieldPolicy{
			{RoleID: "r-sales", Resource: "customers", FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: MaskPhone},
			{RoleID: "r-sales", Resource: "customers", FieldName: "company", CanRead: false, CanWrite: false, MaskStrategy: MaskFull},
		},
	}

	if !p.AllowsFieldNamed("customers", "phone", "read", "customers.phone") {
		t.Fatal("expected masked phone to remain readable")
	}
	if !p.AllowsFieldNamed("customers", "phone", "export", "customers.phone") {
		t.Fatal("expected masked phone to remain exportable")
	}
	if p.AllowsFieldNamed("customers", "phone", "filter", "customers.phone") ||
		p.AllowsFieldNamed("customers", "phone", "sort", "customers.phone") ||
		p.AllowsFieldNamed("customers", "phone", "aggregate", "customers.phone") {
		t.Fatal("masked phone must not allow filter, sort, or aggregate")
	}
	if p.AllowsFieldNamed("customers", "phone", "create", "customers.phone") ||
		p.AllowsFieldNamed("customers", "phone", "update", "customers.phone") {
		t.Fatal("phone with can_write=false must deny create and update")
	}
	if p.FieldMask("customers", "phone") != MaskPhone {
		t.Fatalf("expected MaskPhone, got %s", p.FieldMask("customers", "phone"))
	}
	if p.AllowsFieldNamed("customers", "company", "read", "") {
		t.Fatal("company with can_read=false must deny read")
	}

	// Adding an unmasked readable role unlocks filter and unmasked read.
	p.FieldPolicies = append(p.FieldPolicies, FieldPolicy{
		RoleID: "r-mgr", Resource: "customers", FieldName: "phone", CanRead: true, CanWrite: true, MaskStrategy: MaskNone,
	})
	if p.FieldMask("customers", "phone") != MaskNone {
		t.Fatal("expected unmasked role to clear mask")
	}
	if !p.AllowsFieldNamed("customers", "phone", "filter", "customers.phone") ||
		!p.AllowsFieldNamed("customers", "phone", "update", "customers.phone") {
		t.Fatal("expected unmasked writable role to unlock filter and update")
	}

	if expr := MaskColumnSQL(`src."phone"`, MaskPhone); !strings.Contains(expr, `'****'`) || !strings.Contains(expr, `left(`) {
		t.Fatalf("unexpected MaskPhone SQL: %s", expr)
	}
	if expr := MaskColumnSQL(`src."email"`, MaskEmail); !strings.Contains(expr, `position('@'`) {
		t.Fatalf("unexpected MaskEmail SQL: %s", expr)
	}
	if expr := MaskColumnSQL(`src."phone"`, MaskLast4); !strings.Contains(expr, `right(`) {
		t.Fatalf("unexpected MaskLast4 SQL: %s", expr)
	}
}

func TestRowPoliciesAndPluginAuthorization(t *testing.T) {
	active := map[string]map[string]any{
		"id":       {"name": "id", "type": "text"},
		"status":   {"name": "status", "type": "enum", "defaultValue": "lead"},
		"owner_id": {"name": "owner_id", "type": "text"},
		"phone":    {"name": "phone", "type": "text", "permissionKey": "customers.phone"},
	}
	p := Principal{
		UserID:      "user-42",
		WorkspaceID: "default",
		Service:     bff,
		Scope:       "human",
		Permissions: []string{"app:customers:read", "app:customers:create", "field:customers.phone:read"},
		RoleGrants: []RoleGrant{
			{ID: "r1", Code: "sales_a", Permissions: []string{"app:customers:read", "app:customers:create", "field:customers.phone:read"}},
			{ID: "r2", Code: "sales_b", Permissions: []string{"app:customers:read"}},
		},
		FieldPolicies: []FieldPolicy{
			{RoleID: "r1", Resource: "customers", FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: MaskPhone},
		},
		RowPolicies: []RowPolicy{
			{RoleID: "r1", Resource: "customers", FieldName: "status", Operator: "in", Values: []any{"active", "lead"}},
			{RoleID: "r1", Resource: "customers", FieldName: "owner_id", Operator: "eq", Values: []any{"$current_user_id"}},
			{RoleID: "r2", Resource: "customers", FieldName: "status", Operator: "eq", Values: []any{"active"}},
		},
	}

	where, args, err := p.RowFilterSQL("customers", "read", "src", active, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(where, `src."status" IN ($3, $4)`) || !strings.Contains(where, `src."owner_id" = $5`) || !strings.Contains(where, " OR ") {
		t.Fatalf("unexpected row filter SQL: %s args=%v", where, args)
	}
	if len(args) != 4 || args[2] != "user-42" {
		t.Fatalf("expected resolved $current_user_id in args, got %v", args)
	}

	// CreateRecord only granted by r1 (requires status IN active/lead AND owner_id == user-42)
	ok, err := p.RowMatchesRecord("customers", "create", active, map[string]any{"owner_id": "user-42"})
	if err != nil || !ok {
		t.Fatalf("expected default status=lead + owner_id=user-42 to match, got ok=%v err=%v", ok, err)
	}
	ok, err = p.RowMatchesRecord("customers", "create", active, map[string]any{"status": "paused", "owner_id": "user-42"})
	if err != nil || ok {
		t.Fatalf("expected status=paused to fail row match, got ok=%v err=%v", ok, err)
	}

	// Plugin authorization uses the exact same field/mask/row engine.
	scope, err := p.AuthorizePluginData("customers", "read", active, "src", 0)
	if err != nil {
		t.Fatal(err)
	}
	if !scope.AllowedFields["phone"] || scope.FieldMasks["phone"] != MaskPhone || scope.RowWhereSQL == "" {
		t.Fatalf("unexpected plugin read scope: %+v", scope)
	}
	if _, err := p.AuthorizePluginData("customers", "delete", active, "src", 0); err == nil {
		t.Fatal("expected unauthorized plugin delete to be denied")
	}

	// Unknown field in a row policy fails closed.
	bad := p
	bad.RowPolicies = []RowPolicy{{RoleID: "r1", Resource: "customers", FieldName: "missing_col", Operator: "eq", Values: []any{"x"}}}
	if _, _, err := bad.RowFilterSQL("customers", "read", "src", active, 0); err == nil {
		t.Fatal("expected fail-closed error for unknown row policy field")
	}
}
