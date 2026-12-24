package proposal

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"reflect"
	"slices"
	"time"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
)

type Change struct {
	Path        string `json:"path"`
	Kind        string `json:"kind"`
	Description string `json:"description"`
}

type Changes struct {
	Target       registry.Snapshot
	Diff         map[string][]Change
	Risk, Impact string
	Reversible   bool
}

type element = map[string]any

// Inputs are structurally validated JSON. Clone before applying a patch: the
// original snapshot and the request must remain stable for preview and hashing.
func plan(v *registry.Validator, resource string, base int32, current registry.Snapshot, ops []any, restore *registry.Snapshot, now time.Time) (Changes, error) {
	if base < 0 || base == math.MaxInt32 || (base == 0) != (current.Data == nil) {
		return Changes{}, fmt.Errorf("invalid base revision")
	}
	if base > 0 && (current.Data["revision"] != float64(base) || current.Data["resource"] != resource) {
		return Changes{}, fmt.Errorf("base snapshot does not match the request")
	}
	source := current
	if restore != nil {
		if len(ops) != 0 || base < 2 || restore.Data["resource"] != resource {
			return Changes{}, fmt.Errorf("invalid rollback target")
		}
		rev, ok := restore.Data["revision"].(float64)
		if !ok || rev < 1 || rev >= float64(base) {
			return Changes{}, fmt.Errorf("rollback must target an earlier published revision")
		}
		source = *restore
	}
	type inputs struct {
		Snapshot registry.Snapshot
		Ops      []any
	}
	raw, err := json.Marshal(inputs{source, ops})
	if err != nil {
		return Changes{}, err
	}
	var owned inputs
	if err = json.Unmarshal(raw, &owned); err != nil {
		return Changes{}, err
	}
	target := owned.Snapshot
	stamp := now.UTC().Format(time.RFC3339Nano)
	switch {
	case restore != nil:
		if err := restoreConfiguration(current, target, stamp); err != nil {
			return Changes{}, err
		}
	case base == 0:
		if len(ops) != 1 || owned.Ops[0].(element)["op"] != "create_resource" {
			return Changes{}, fmt.Errorf("creation requires one create_resource")
		}
		data := owned.Ops[0].(element)["dataSchema"].(element)
		if data["resource"] != resource || data["revision"] != float64(0) || data["softDelete"] == false {
			return Changes{}, fmt.Errorf("expected matching draft with soft deletion")
		}
		target, err = derive(data)
		if err != nil {
			return Changes{}, err
		}
	default:
		for i, item := range owned.Ops {
			if err := applyPatch(target, item.(element), stamp); err != nil {
				return Changes{}, fmt.Errorf("operations[%d]: %w", i, err)
			}
		}
	}
	for _, doc := range []element{target.Data, target.View, target.Action} {
		doc["revision"] = float64(base + 1)
	}
	if err := v.Validate(resource, base+1, target); err != nil {
		return Changes{}, err
	}
	return describeChanges(current, target, restore != nil)
}

func lookup(items any, key string, value any) element {
	for _, item := range items.([]any) {
		obj := item.(element)
		if obj[key] == value {
			return obj
		}
	}
	return nil
}

func applyPatch(s registry.Snapshot, op element, stamp string) error {
	fields := s.Data["fields"].([]any)
	actions := s.Action["actions"].([]any)
	switch op["op"] {
	case "add_field":
		f := op["field"].(element)
		if lookup(fields, "name", f["name"]) != nil || f["deprecatedAt"] != nil || !canDeactivate(f, s.Data) {
			return fmt.Errorf("expected new, active, optional field without physical dependencies")
		}
		s.Data["fields"] = append(fields, f)
		deriveField(s.View, f)
	case "deprecate_field":
		name := op["fieldName"]
		f := lookup(fields, "name", name)
		if f == nil || f["deprecatedAt"] != nil || !canDeactivate(f, s.Data) {
			return fmt.Errorf("field is absent, inactive or has physical dependencies")
		}
		f["deprecatedAt"] = stamp
		removeReferences(s.View, name)
		// The Registry rejects unresolved dependencies (e.g. an export).
	case "upsert_view_column", "upsert_view_filter":
		key := "column"
		if op["op"] == "upsert_view_filter" {
			key = "filter"
		}
		item := op[key].(element)
		f := lookup(fields, "name", item["field"])
		if f == nil || f["deprecatedAt"] != nil {
			return fmt.Errorf("expected active field")
		}
		items := s.View[key+"s"].([]any)
		for i, old := range items {
			if old.(element)["field"] == item["field"] {
				items[i] = item
				return nil
			}
		}
		s.View[key+"s"] = append(items, item)
	case "reorder_view_columns":
		rawOrder := op["fields"].([]any)
		columns := s.View["columns"].([]any)
		if len(rawOrder) != len(columns) {
			return fmt.Errorf("column order must include every current column exactly once")
		}
		byField := make(map[string]element, len(columns))
		for _, raw := range columns {
			col := raw.(element)
			name := col["field"].(string)
			if _, dup := byField[name]; dup {
				return fmt.Errorf("cannot reorder duplicate column %s", name)
			}
			byField[name] = col
		}
		reordered := make([]any, 0, len(columns))
		seen := make(map[string]bool, len(columns))
		for _, raw := range rawOrder {
			name := raw.(string)
			col, ok := byField[name]
			if !ok || seen[name] {
				return fmt.Errorf("column order must be an exact permutation of current columns")
			}
			seen[name] = true
			reordered = append(reordered, col)
		}
		s.View["columns"] = reordered
	case "upsert_form_field":
		item := op["field"].(element)
		f := lookup(fields, "name", item["field"])
		if f == nil || f["deprecatedAt"] != nil {
			return fmt.Errorf("expected active field")
		}
		form := s.View["form"].(element)
		sections := form["sections"].([]any)
		for _, rawSec := range sections {
			sec := rawSec.(element)
			secFields := sec["fields"].([]any)
			for i, rawField := range secFields {
				if rawField.(element)["field"] == item["field"] {
					secFields[i] = item
					return nil
				}
			}
		}
		targetSection := sections[0].(element)
		if title, ok := op["sectionTitle"].(string); ok && title != "" {
			found := false
			for _, rawSec := range sections {
				sec := rawSec.(element)
				if sec["title"] == title {
					targetSection = sec
					found = true
					break
				}
			}
			if !found {
				return fmt.Errorf("unknown form section %s", title)
			}
		}
		targetSection["fields"] = append(targetSection["fields"].([]any), item)
	case "mount_action":
		a := op["action"].(element)
		kind, _ := a["handler"].(element)["kind"].(string)
		if (kind != "builtin_crud" && kind != "builtin_export") || lookup(actions, "id", a["id"]) != nil {
			return fmt.Errorf("expected a new built-in CRUD or export action")
		}
		if kind == "builtin_export" {
			if rawLimit, ok := a["handler"].(element)["asyncThresholdRows"].(float64); ok && (rawLimit < 1 || rawLimit > 5000) {
				return fmt.Errorf("export row threshold must be between 1 and 5000")
			}
		}
		s.Action["actions"] = append(actions, a)
	case "toggle_action":
		a := lookup(actions, "id", op["actionId"])
		if a == nil {
			return fmt.Errorf("unknown or unsupported action")
		}
		kind, _ := a["handler"].(element)["kind"].(string)
		if kind != "builtin_crud" && kind != "builtin_export" {
			return fmt.Errorf("unknown or unsupported action")
		}
		a["enabled"] = op["enabled"]
	default:
		return fmt.Errorf("unsupported patch")
	}
	return nil
}

func canDeactivate(f, data element) bool {
	validation, _ := f["validation"].(element)
	if f["systemManaged"] == true || f["defaultValue"] != nil || f["index"] == true || validation["required"] == true || validation["unique"] == true {
		return false
	}
	for _, item := range data["indexes"].([]any) {
		if slices.Contains(item.(element)["columns"].([]any), f["name"]) {
			return false
		}
	}
	return true
}

func removeReferences(view element, name any) {
	matches := func(raw any) bool { return raw.(element)["field"] == name }
	for _, key := range []string{"columns", "filters"} {
		view[key] = slices.DeleteFunc(view[key].([]any), matches)
	}
	sort, _ := view["defaultSort"].(element)
	if sort["field"] == name {
		delete(view, "defaultSort")
	}
	form := view["form"].(element)
	sections := form["sections"].([]any)
	for _, raw := range sections {
		section := raw.(element)
		section["fields"] = slices.DeleteFunc(section["fields"].([]any), matches)
	}
	// A later add_field can recreate the section. Otherwise final validation
	// rejects an empty form instead of publishing an unusable layout.
	form["sections"] = slices.DeleteFunc(sections, func(raw any) bool {
		return len(raw.(element)["fields"].([]any)) == 0
	})
}

// Published M1 schemas are append-only. A historical prefix may reactivate
// compatible columns, but must never erase metadata about later physical columns.
func restoreConfiguration(current, target registry.Snapshot, stamp string) error {
	for _, item := range target.Action["actions"].([]any) {
		action := item.(element)
		kind, _ := action["handler"].(element)["kind"].(string)
		if kind != "builtin_crud" && kind != "builtin_export" &&
			!reflect.DeepEqual(action, lookup(current.Action["actions"], "id", action["id"])) {
			return fmt.Errorf("cannot enable unsupported actions through rollback")
		}
	}
	shape := func(data element) element {
		obj := maps.Clone(data)
		delete(obj, "revision")
		delete(obj, "fields")
		return obj
	}
	fields := current.Data["fields"].([]any)
	past := target.Data["fields"].([]any)
	if len(past) > len(fields) || !reflect.DeepEqual(shape(current.Data), shape(target.Data)) {
		return fmt.Errorf("incompatible resource configuration")
	}
	for i, raw := range fields {
		f := raw.(element)
		if i >= len(past) {
			if !canDeactivate(f, current.Data) {
				return fmt.Errorf("cannot deactivate later column %s", f["name"])
			}
			retained := maps.Clone(f)
			if retained["deprecatedAt"] == nil {
				retained["deprecatedAt"] = stamp
			}
			past = append(past, retained)
			continue
		}
		old := past[i].(element)
		lhs, rhs := maps.Clone(f), maps.Clone(old)
		delete(lhs, "deprecatedAt")
		delete(rhs, "deprecatedAt")
		if !reflect.DeepEqual(lhs, rhs) || (old["deprecatedAt"] != f["deprecatedAt"] && !canDeactivate(f, current.Data)) {
			return fmt.Errorf("incompatible column %s", f["name"])
		}
	}
	target.Data["fields"] = past
	return nil
}
