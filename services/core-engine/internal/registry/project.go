package registry

import "github.com/forma-ai/forma/services/core-engine/internal/gateway"

type fieldAccess struct{ read, filter, create, update, export bool }

type projection struct {
	fields             map[string]fieldAccess
	required           map[string]bool // required inputs not satisfied by defaults or the projected form
	exportable         []any
	canCreate, canEdit bool
}

// project consumes a validated, request-local snapshot. Never cache its result:
// the same revision can produce a different view after a role change.
func project(s Snapshot, p gateway.Principal) Snapshot {
	viewer := projection{fields: make(map[string]fieldAccess), required: make(map[string]bool)}
	viewer.projectData(s.Data, p)
	viewer.projectView(s.View)
	viewer.projectActions(s.Action, p)
	return s
}

func (v *projection) projectData(data map[string]any, p gateway.Principal) {
	resource := data["resource"].(string)
	data["fields"] = projectItems(data["fields"], func(field map[string]any) bool {
		if field["deprecatedAt"] != nil {
			return false
		}
		name := field["name"].(string)
		managed := field["systemManaged"] == true
		validation, _ := field["validation"].(map[string]any)
		if !managed && validation["required"] == true && field["defaultValue"] == nil {
			v.required[name] = true
		}
		key, _ := field["permissionKey"].(string)
		if !p.AllowsFieldNamed(resource, name, "read", key) {
			return false
		}
		v.fields[name] = fieldAccess{
			read:   true,
			filter: p.AllowsFieldNamed(resource, name, "filter", key),
			create: !managed && p.AllowsFieldNamed(resource, name, "create", key),
			update: !managed && p.AllowsFieldNamed(resource, name, "update", key),
			export: p.AllowsFieldNamed(resource, name, "export", key),
		}
		if v.fields[name].export {
			v.exportable = append(v.exportable, name)
		}
		return true
	})
	data["indexes"] = projectItems(data["indexes"], func(index map[string]any) bool {
		for _, name := range index["columns"].([]any) {
			if !v.fields[name.(string)].read {
				return false
			}
		}
		return true
	})
	// Cross-resource permissions are outside the single-table M1 contract.
	data["relations"] = []any{}
}

func (v *projection) projectView(view map[string]any) {
	filterable := func(item map[string]any) bool { return v.fields[item["field"].(string)].filter }
	if sort, ok := view["defaultSort"].(map[string]any); ok && !filterable(sort) {
		delete(view, "defaultSort")
	}
	view["filters"] = projectItems(view["filters"], filterable)
	columns := projectItems(view["columns"], func(item map[string]any) bool {
		a := v.fields[item["field"].(string)]
		if !a.read {
			return false
		}
		if !a.filter {
			item["sortable"] = false
		}
		return true
	})
	form := view["form"].(map[string]any)
	sections := projectItems(form["sections"], func(section map[string]any) bool {
		layout := projectItems(section["fields"], func(item map[string]any) bool {
			name := item["field"].(string)
			a := v.fields[name]
			if !a.read {
				return false
			}
			item["hiddenInCreate"] = !a.create || item["hiddenInCreate"] == true
			item["readonlyOnEdit"] = !a.update || item["readonlyOnEdit"] == true
			if item["hiddenInCreate"] == false {
				delete(v.required, name)
				v.canCreate = true
			}
			v.canEdit = v.canEdit || item["readonlyOnEdit"] == false
			return true
		})
		section["fields"] = layout
		return len(layout) > 0
	})
	// Draft 7 requires a nonempty table and form. The validated system id
	// is always readable for a table reader and never writable.
	if len(columns) == 0 {
		columns = []any{map[string]any{"field": "id", "width": "auto", "sortable": false, "formatter": "plain", "visible": true}}
	}
	if len(sections) == 0 {
		id := map[string]any{"field": "id", "widget": "input", "colSpan": float64(1), "hiddenInCreate": true, "readonlyOnEdit": true}
		sections = []any{map[string]any{"title": "ID", "fields": []any{id}}}
	}
	view["columns"], form["sections"] = columns, sections
}

func (v *projection) projectActions(action map[string]any, p gateway.Principal) {
	action["actions"] = projectItems(action["actions"], func(item map[string]any) bool {
		if item["enabled"] == false || !p.Allows(item["permission"].(string)) {
			return false
		}
		handler := item["handler"].(map[string]any)
		switch handler["kind"] {
		case "builtin_crud":
			switch handler["operation"] {
			case "create":
				return v.canCreate && len(v.required) == 0
			case "edit":
				return v.canEdit
			case "delete":
				return true
			}
		case "builtin_export":
			// Do not silently redefine an explicit export. Implicit exports
			// must carry an allowlist rather than defaulting to every column.
			names, ok := handler["columns"].([]any)
			if !ok {
				handler["columns"] = v.exportable
				return len(v.exportable) > 0
			}
			for _, name := range names {
				if !v.fields[name.(string)].export {
					return false
				}
			}
			return len(names) > 0
		}
		return false
	})
}

func projectItems(value any, keep func(map[string]any) bool) []any {
	items, _ := value.([]any)
	out := make([]any, 0, len(items))
	for _, item := range items {
		if keep(item.(map[string]any)) {
			out = append(out, item)
		}
	}
	return out
}
