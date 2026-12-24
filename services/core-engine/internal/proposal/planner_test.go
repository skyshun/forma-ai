package proposal

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
)

var plannedAt = time.Date(2026, 12, 21, 4, 0, 0, 0, time.UTC)

func customerDraft(t *testing.T) element {
	t.Helper()
	raw, err := os.ReadFile("../../../../examples/schemas/customer/data.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc element
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	doc["revision"] = float64(0)
	return doc
}

func plannerFixture(t *testing.T) (*registry.Validator, registry.Snapshot) {
	t.Helper()
	v, err := registry.NewValidator()
	if err != nil {
		t.Fatal(err)
	}
	input := []any{element{"op": "create_resource", "dataSchema": customerDraft(t)}}
	first, err := plan(v, "customers", 0, registry.Snapshot{}, input, nil, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Diff["data"]) < 6 || len(first.Diff["view"]) == 0 || len(first.Diff["action"]) != 3 || first.Reversible {
		t.Fatalf("unexpected create preview: %+v", first.Diff)
	}
	return v, first.Target
}

func TestPlanDerivation(t *testing.T) {
	v, current := plannerFixture(t)
	if len(current.View["columns"].([]any)) != 6 || len(current.View["filters"].([]any)) != 4 {
		t.Fatal("expected one column per field and one filter per user field")
	}
	section := current.View["form"].(element)["sections"].([]any)[0].(element)
	if len(section["fields"].([]any)) != 4 || lookup(section["fields"], "field", "status")["widget"] != "select" {
		t.Fatal("form must contain four editable fields including status select")
	}
	minimal := customerDraft(t)
	minimal["fields"] = []any{element{"type": "text", "name": "name", "label": "Name"}}
	delete(minimal, "indexes")
	ops := []any{element{"op": "create_resource", "dataSchema": minimal}}
	first, err := plan(v, "customers", 0, registry.Snapshot{}, ops, nil, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Target.Data["fields"].([]any)) != 3 || len(minimal["fields"].([]any)) != 1 {
		t.Fatal("expected system columns without modifying request")
	}
}

func TestPlanPatchAndRollback(t *testing.T) {
	v, current := plannerFixture(t)
	original, _ := json.Marshal(current)
	ops := []any{
		element{"op": "add_field", "field": element{"type": "integer", "name": "visits", "label": "Visits"}},
		element{"op": "upsert_view_column", "column": element{"field": "visits", "width": "lg"}},
		element{"op": "upsert_view_filter", "filter": element{"field": "visits", "widget": "number_input", "operator": "eq"}},
		element{"op": "mount_action", "action": crudAction("customers", "edit", "编辑", "row", "update")},
		element{"op": "toggle_action", "actionId": "extra", "enabled": false},
	}
	ops[3].(element)["action"].(element)["id"] = "extra"
	second, err := plan(v, "customers", 1, current, ops, nil, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	if lookup(second.Target.View["columns"], "field", "visits")["width"] != "lg" ||
		lookup(second.Target.View["filters"], "field", "visits")["operator"] != "eq" ||
		lookup(second.Target.Action["actions"], "id", "extra")["enabled"] != false {
		t.Fatal("patch order not preserved")
	}
	third, err := plan(v, "customers", 2, second.Target, []any{element{"op": "deprecate_field", "fieldName": "company"}}, nil, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	if third.Risk != "breaking" || lookup(third.Target.View["columns"], "field", "company") != nil || lookup(third.Target.View["filters"], "field", "company") != nil {
		t.Fatal("deprecation must remove all view references")
	}
	restored, err := plan(v, "customers", 3, third.Target, nil, &current, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	fields := restored.Target.Data["fields"]
	if restored.Target.Data["revision"] != float64(4) || lookup(fields, "name", "visits")["deprecatedAt"] == nil ||
		lookup(fields, "name", "company")["deprecatedAt"] != nil || lookup(restored.Target.View["columns"], "field", "company") == nil {
		t.Fatal("configuration rollback corrupted history or discarded physical columns")
	}
	after, _ := json.Marshal(current)
	if !reflect.DeepEqual(original, after) {
		t.Fatal("mutated original snapshot")
	}
	lookup(current.Data["fields"], "name", "company")["type"] = "integer"
	if _, err := plan(v, "customers", 3, third.Target, nil, &current, plannedAt); err == nil {
		t.Fatal("accepted incompatible physical rollback")
	}
}

func TestPlanUnsafeChanges(t *testing.T) {
	v, current := plannerFixture(t)
	for _, invalid := range []element{
		{"op": "deprecate_field", "fieldName": "id"},
		{"op": "deprecate_field", "fieldName": "phone"},
		{"op": "deprecate_field", "fieldName": "status"},
		{"op": "add_field", "field": element{"name": "remarks", "type": "text", "label": "Remarks", "validation": element{"required": true}}},
		{"op": "upsert_view_column", "column": element{"field": "missing"}},
		{"op": "reorder_view_columns", "fields": []any{"full_name", "phone"}},
		{"op": "reorder_view_columns", "fields": []any{"full_name", "full_name", "phone", "company", "status", "created_at"}},
		{"op": "upsert_form_field", "field": element{"field": "missing", "widget": "input"}},
		{"op": "upsert_form_field", "field": element{"field": "company", "widget": "number_input"}},
		{"op": "upsert_form_field", "field": element{"field": "id", "widget": "input", "readonlyOnEdit": false, "hiddenInCreate": false}},
		{"op": "toggle_action", "actionId": "missing", "enabled": false},
		{"op": "mount_action", "action": element{"id": "hook", "handler": element{"kind": "webhook"}}},
		{"op": "mount_action", "action": element{"id": "export", "handler": element{"kind": "builtin_export", "asyncThresholdRows": float64(5001)}}},
	} {
		ops := []any{element{"op": "toggle_action", "actionId": "edit", "enabled": false}, invalid}
		if _, err := plan(v, "customers", 1, current, ops, nil, plannedAt); err == nil {
			t.Errorf("accepted unsafe operation %v", invalid)
		}
		if lookup(current.Action["actions"], "id", "edit")["enabled"] != true {
			t.Fatal("bad batch had side effects")
		}
	}
}

func TestPlanApprovalDiff(t *testing.T) {
	v, current := plannerFixture(t)
	current.View["defaultSort"].(element)["field"] = "company"
	ops := []any{element{"op": "deprecate_field", "fieldName": "company"}}
	p, err := plan(v, "customers", 1, current, ops, nil, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	removed := map[string]string{}
	for _, diff := range p.Diff["view"] {
		if diff.Kind == "remove" {
			removed[diff.Path] = diff.Description
		}
	}
	for _, path := range []string{"view.defaultSort", "view.columns.company", "view.filters.company", "view.form.fields.company"} {
		if !strings.Contains(removed[path], "company") {
			t.Errorf("missing affected field for %s in %v", path, removed)
		}
	}

	// Historical configurations can differ solely in their display order.
	_, past := plannerFixture(t)
	past.View["defaultSort"].(element)["field"] = "company"
	for _, doc := range []element{current.Data, current.View, current.Action} {
		doc["revision"] = float64(2)
	}
	columns := current.View["columns"].([]any)
	columns[0], columns[1] = columns[1], columns[0]
	restored, err := plan(v, "customers", 2, current, nil, &past, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	if changes := restored.Diff["view"]; len(changes) != 1 || changes[0].Path != "view.columns" ||
		!strings.Contains(changes[0].Description, "id、full_name") {
		t.Fatalf("missing rollback order: %+v", changes)
	}
}

func TestPlanRepeatedViewReferences(t *testing.T) {
	v, current := plannerFixture(t)
	current.View["filters"] = append(current.View["filters"].([]any),
		element{"field": "company", "widget": "input", "operator": "eq"})
	noop := []any{element{"op": "toggle_action", "actionId": "edit", "enabled": true}}
	if _, err := plan(v, "customers", 1, current, noop, nil, plannedAt); err == nil {
		t.Fatal("an unchanged secondary filter made a no-op publishable")
	}
}

func TestPlanVisualConfiguratorAndRollback(t *testing.T) {
	v, current := plannerFixture(t)
	ops := []any{
		element{"op": "upsert_view_column", "column": element{"field": "created_at", "visible": false, "width": "sm", "sortable": true, "formatter": "datetime"}},
		element{"op": "reorder_view_columns", "fields": []any{"company", "id", "full_name", "phone", "status", "created_at"}},
		element{"op": "upsert_form_field", "field": element{"field": "company", "widget": "textarea", "colSpan": float64(2), "readonlyOnEdit": false, "hiddenInCreate": false}},
	}
	second, err := plan(v, "customers", 1, current, ops, nil, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	if second.Risk != "safe" || len(second.Diff["data"]) != 0 || len(second.Diff["action"]) != 0 {
		t.Fatalf("expected safe view-only diff, got risk=%s diff=%+v", second.Risk, second.Diff)
	}
	cols := second.Target.View["columns"].([]any)
	if cols[0].(element)["field"] != "company" || lookup(cols, "field", "created_at")["visible"] != false {
		t.Fatalf("unexpected columns after visual patch: %+v", cols)
	}
	if lookup(formFields(second.Target.View), "field", "company")["widget"] != "textarea" {
		t.Fatalf("expected company form widget to switch to textarea")
	}
	// Hiding every column must be rejected.
	hideAll := make([]any, 0, len(cols))
	for _, raw := range cols {
		col := raw.(element)
		hideAll = append(hideAll, element{"op": "upsert_view_column", "column": element{"field": col["field"], "visible": false}})
	}
	if _, err := plan(v, "customers", 2, second.Target, hideAll, nil, plannedAt); err == nil {
		t.Fatal("accepted hiding every visible column")
	}
	// Rollback from v2 to v1 restores order, visibility, and original widget.
	restored, err := plan(v, "customers", 2, second.Target, nil, &current, plannedAt)
	if err != nil {
		t.Fatal(err)
	}
	restoredCols := restored.Target.View["columns"].([]any)
	if restoredCols[0].(element)["field"] != "id" || lookup(restoredCols, "field", "created_at")["visible"] != true {
		t.Fatalf("rollback failed to restore column order/visibility: %+v", restoredCols)
	}
	if lookup(formFields(restored.Target.View), "field", "company")["widget"] != "input" {
		t.Fatalf("rollback failed to restore original form widget")
	}
}
