package registry

import (
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// Use the same property paths for the test mutations and the expected errors.
func atPath(s Snapshot, path string) any {
	var node any = schemaObject{"data": s.Data, "view": s.View, "action": s.Action}
	for _, key := range strings.FieldsFunc(path, func(r rune) bool { return r == '.' || r == '[' || r == ']' }) {
		if index, err := strconv.Atoi(key); err == nil {
			node = node.([]any)[index]
		} else {
			node = node.(schemaObject)[key]
		}
	}
	return node
}

func TestSnapshotDefaults(t *testing.T) {
	v, err := NewValidator()
	if err != nil {
		t.Fatal(err)
	}
	s := projectionFixture(t)
	defaults := schemaObject{
		"data.primaryKey": "id", "data.softDelete": true, "data.indexes[0].unique": false,
		"data.fields[3].validation.required": false, "data.fields[3].validation.unique": false,
		"data.fields[3].index": false, "data.fields[3].systemManaged": false,
		"data.fields[4].validation.enumOptions[0].tone": "default",
		"view.pageSize": float64(20), "view.filters": []any{}, "view.form.mode": "drawer",
		"view.columns[0].width": "auto", "view.columns[0].formatter": "plain",
		"view.columns[0].visible": true, "view.columns[0].sortable": false,
		"view.form.sections[0].fields[0].colSpan":        float64(1),
		"view.form.sections[0].fields[0].readonlyOnEdit": false,
		"view.form.sections[0].fields[0].hiddenInCreate": false,
		"action.actions[1].enabled":                      true, "action.actions[1].variant": "outline",
		"action.actions[1].handler.asyncThresholdRows": float64(5000),
		"action.actions[1].handler.format":             "xlsx",
	}
	for path := range defaults {
		i := strings.LastIndexByte(path, '.')
		delete(atPath(s, path[:i]).(schemaObject), path[i+1:])
	}
	delete(atPath(s, "data.fields[3]").(schemaObject), "validation")
	if err := v.Validate("customers", 1, s); err != nil {
		t.Fatal(err)
	}
	for key, want := range defaults {
		if got := atPath(s, key); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %v, want %v", key, got, want)
		}
	}
}

func TestSnapshotSemantics(t *testing.T) {
	v, err := NewValidator()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path  string
		value any
	}{
		{"data.primaryKey", "other"},
		{"data.fields[0].systemManaged", false},
		{"data.fields[0].permissionKey", "customers.id"},
		{"data.fields[1].name", "id"},
		{"data.fields[1].name", "sys_fake"},
		{"data.fields[1].name", "xmin"},
		{"data.fields[2].defaultValue", "invalid-phone"},
		{"data.fields[2].validation.pattern", "(?=unsupported)"},
		{"data.fields[4].defaultValue", "other"},
		{"data.fields[4].validation.enumOptions[1].value", "lead"},
		{"data.indexes[0].columns[1]", "missing"},
		{"data.indexes[0].columns[1]", "status"},
		{"view.defaultSort.field", "missing"},
		{"view.columns[0].field", "missing"},
		{"view.columns[0].formatter", "currency"},
		{"view.filters[0].operator", "date_range"},
		{"view.filters[0].widget", "switch"},
		{"view.form.sections[0].fields[0].field", "id"},
		{"view.form.sections[0].fields[0].widget", "number_input"},
		{"action.actions[1].id", "create_customer"},
		{"action.actions[1].handler.columns[1]", "missing"},
		{"action.actions[1].handler.format", "csv"},
		{"action.actions[2].permission", "app:customers:edit"},
		{"action.actions[3].handler.operation", "batch_delete"},
		{"action.actions[3].scope", "batch"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			s := projectionFixture(t)
			if strings.HasSuffix(tc.path, "]") {
				i := strings.LastIndexByte(tc.path, '[')
				index, err := strconv.Atoi(tc.path[i+1 : len(tc.path)-1])
				if err != nil {
					t.Fatal(err)
				}
				atPath(s, tc.path[:i]).([]any)[index] = tc.value
			} else {
				i := strings.LastIndexByte(tc.path, '.')
				atPath(s, tc.path[:i]).(schemaObject)[tc.path[i+1:]] = tc.value
			}
			if err := v.Validate("customers", 1, s); err == nil || !strings.HasPrefix(err.Error(), tc.path+":") {
				t.Fatalf("expected error at %s, got %v", tc.path, err)
			}
		})
	}
}

func TestSnapshotDependencies(t *testing.T) {
	v, err := NewValidator()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path   string
		mutate func(Snapshot)
	}{
		{"data.fields[4].validation.enumOptions", func(s Snapshot) {
			delete(atPath(s, "data.fields[4].validation").(schemaObject), "enumOptions")
		}},
		{"data.indexes[1].name", func(s Snapshot) {
			s.Data["indexes"] = append(s.Data["indexes"].([]any), atPath(s, "data.indexes[0]"))
		}},
		{"view.columns[2].field", func(s Snapshot) {
			atPath(s, "data.fields[3]").(schemaObject)["deprecatedAt"] = "2026-12-01T00:00:00Z"
		}},
		{"action.actions[0].handler.kind", func(s Snapshot) {
			atPath(s, "action.actions[0]").(schemaObject)["handler"] = schemaObject{"kind": "webhook", "endpointRef": "fake"}
		}},
	} {
		t.Run(tc.path, func(t *testing.T) {
			s := projectionFixture(t)
			tc.mutate(s)
			if err := v.Validate("customers", 1, s); err == nil || !strings.HasPrefix(err.Error(), tc.path+":") {
				t.Fatalf("expected error at %s, got %v", tc.path, err)
			}
		})
	}
}

func TestFieldDefaults(t *testing.T) {
	for _, tc := range []struct {
		kind      string
		good, bad any
	}{
		{"boolean", false, "false"},
		{"integer", float64(1), 1.1},
		{"integer", float64(0), float64(1 << 31)},
		{"date", "2024-02-29", "2025-02-29"},
		{"datetime", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00"},
		{"decimal", "1.00000000000000001", 1.1},
		{"json", "{}", "{"},
	} {
		f := schemaObject{"name": "test", "type": tc.kind, "defaultValue": tc.good}
		if err := validateDataField(f); err != nil {
			t.Errorf("%s: %v", tc.kind, err)
		}
		f["defaultValue"] = tc.bad
		if err := validateDataField(f); err == nil {
			t.Errorf("%s: accepted %v", tc.kind, tc.bad)
		}
	}
	if withinDecimalBounds("1.00000000000000001", schemaObject{"max": float64(1)}) {
		t.Fatal("decimal precision lost")
	}
}
