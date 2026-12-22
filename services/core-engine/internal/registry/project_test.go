package registry

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
)

func projectionFixture(t *testing.T) Snapshot {
	t.Helper()
	var s Snapshot
	for name, target := range map[string]*map[string]any{"data": &s.Data, "view": &s.View, "action": &s.Action} {
		b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "examples", "schemas", "customer", name+".json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(b, target); err != nil {
			t.Fatal(err)
		}
	}
	return s
}

func projectedIDs(s Snapshot) []string {
	var ids []string
	for _, item := range s.Action["actions"].([]any) {
		ids = append(ids, item.(map[string]any)["id"].(string))
	}
	return ids
}

func checkedProjection(t *testing.T, s Snapshot, p gateway.Principal) Snapshot {
	t.Helper()
	v, err := NewValidator()
	if err != nil {
		t.Fatal(err)
	}
	if err := v.Validate("customers", 1, s); err != nil {
		t.Fatalf("invalid fixture: %v", err)
	}
	got := project(s, p)
	if err := v.Validate("customers", 1, got); err != nil {
		t.Fatalf("invalid projection: %v", err)
	}
	return got
}

func TestProjectPermissions(t *testing.T) {
	const read = "field:customers.phone:read"
	const write = "field:customers.phone:write"
	permissions := []string{"app:*:read", "app:*:create", "app:*:update", "app:*:delete", "app:*:export"}
	for _, tc := range []struct {
		name                        string
		service, scope              string
		grants                      []string
		phoneVisible, phoneWritable bool
		actions                     []string
	}{
		{"default deny", "bff", "human", nil, false, false, []string{"edit_customer", "delete_customer"}},
		{"write only", "bff", "human", []string{write}, false, false, []string{"edit_customer", "delete_customer"}},
		{"read only", "bff", "human", []string{read}, true, false, []string{"export_excel", "edit_customer", "delete_customer"}},
		{"read and write", "bff", "human", []string{read, write}, true, true, []string{"create_customer", "export_excel", "edit_customer", "delete_customer"}},
		{"AI catalog", "ai", "catalog", []string{read, write}, true, false, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := gateway.Principal{Service: tc.service, Scope: tc.scope, Permissions: append(permissions, tc.grants...)}
			s := projectionFixture(t)
			s.Data["indexes"] = []any{map[string]any{"name": "idx_phone", "columns": []any{"company", "phone"}}}
			s.View["defaultSort"] = map[string]any{"field": "phone", "direction": "desc"}
			got := checkedProjection(t, s, p)
			if ids := projectedIDs(got); !slices.Equal(ids, tc.actions) {
				t.Fatalf("unexpected actions %v", ids)
			}
			raw, err := json.Marshal(got)
			if err != nil || bytes.Contains(raw, []byte("phone")) != tc.phoneVisible {
				t.Fatalf("unexpected phone visibility, err=%v", err)
			}
			form := got.View["form"].(map[string]any)
			found := false
			for _, section := range form["sections"].([]any) {
				for _, field := range section.(map[string]any)["fields"].([]any) {
					f := field.(map[string]any)
					if f["field"] == "phone" {
						found = true
						if f["readonlyOnEdit"] != !tc.phoneWritable || f["hiddenInCreate"] != !tc.phoneWritable {
							t.Fatal("wrong phone write policy")
						}
					}
				}
			}
			if found != tc.phoneVisible {
				t.Fatal("wrong phone visibility in form")
			}
		})
	}
}

func TestProjectEmptyLayoutsAndImplicitExport(t *testing.T) {
	s := projectionFixture(t)
	s.View["columns"] = []any{map[string]any{"field": "phone"}}
	form := s.View["form"].(map[string]any)
	form["sections"] = []any{map[string]any{"title": "phone", "fields": []any{map[string]any{"field": "phone", "widget": "phone_mask"}}}}
	for _, item := range s.Data["fields"].([]any) {
		if field := item.(map[string]any); field["name"] == "company" {
			field["deprecatedAt"] = "2026-01-01T00:00:00Z"
		}
	}
	for _, item := range s.Action["actions"].([]any) {
		delete(item.(map[string]any)["handler"].(map[string]any), "columns")
	}
	p := gateway.Principal{Service: "bff", Scope: "human", Permissions: []string{"app:customers:read", "app:customers:export", "app:customers:update"}}
	got := checkedProjection(t, s, p)
	if ids := projectedIDs(got); !slices.Equal(ids, []string{"export_excel"}) {
		t.Fatalf("unexpected actions %v", ids)
	}
	handler := got.Action["actions"].([]any)[0].(map[string]any)["handler"].(map[string]any)
	if !slices.Equal(handler["columns"].([]any), []any{"id", "full_name", "status", "created_at"}) {
		t.Fatal("implicit export did not use readable columns")
	}
	col := got.View["columns"].([]any)[0].(map[string]any)
	section := got.View["form"].(map[string]any)["sections"].([]any)[0].(map[string]any)
	field := section["fields"].([]any)[0].(map[string]any)
	if col["field"] != "id" || field["field"] != "id" || field["readonlyOnEdit"] != true || field["hiddenInCreate"] != true {
		t.Fatal("empty layout must use read-only id")
	}
}
