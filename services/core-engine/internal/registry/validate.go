package registry

import (
	"fmt"
	"strings"
)

type schemaObject = map[string]any

// The three Draft 7 validators guarantee object shapes and JSON primitive
// types. Work on a fresh decode: defaults are annotations in Draft 7.
func validateSemantics(s Snapshot) error {
	if err := validateIdentifier("data.resource", s.Data["resource"].(string)); err != nil {
		return err
	}
	fields := make(activeFields)
	if err := fields.validateData(s.Data); err != nil {
		return err
	}
	if err := fields.validateView(s.View); err != nil {
		return err
	}
	return fields.validateActions(s.Action)
}

var reservedPlatformResources = map[string]bool{
	"system": true, "admin": true, "super_admin": true, "users": true, "roles": true,
	"permissions": true, "audit_logs": true, "models": true, "auth": true, "login": true,
	"plugins": true, "proposals": true, "copilot": true,
}

func validateIdentifier(path, name string) error {
	if strings.HasPrefix(name, "pg_") || strings.HasPrefix(name, "sys_") {
		return fmt.Errorf("%s: reserved identifier", path)
	}
	if (path == "resource" || path == "data.resource") && reservedPlatformResources[name] {
		return fmt.Errorf("%s: reserved platform module identifier", path)
	}
	return nil
}

func schemaDefault(m schemaObject, key string, value any) {
	if _, exists := m[key]; !exists {
		m[key] = value
	}
}

// References in an approved snapshot cannot target a deprecated field.
type activeFields map[string]schemaObject

func (fields activeFields) validateColumns(path string, columns []any) error {
	seen := map[string]bool{}
	for i, raw := range columns {
		name := raw.(string)
		if fields[name] == nil || seen[name] {
			return fmt.Errorf("%s[%d]: expected a distinct active field", path, i)
		}
		seen[name] = true
	}
	return nil
}

func (fields activeFields) validateData(data schemaObject) error {
	schemaDefault(data, "primaryKey", "id")
	schemaDefault(data, "softDelete", true)
	schemaDefault(data, "indexes", []any{})
	schemaDefault(data, "relations", []any{})
	if len(data["relations"].([]any)) != 0 {
		return fmt.Errorf("data.relations: M1 only supports single-table resources")
	}
	seen := map[string]bool{}
	for i, raw := range data["fields"].([]any) {
		f := raw.(schemaObject)
		path := fmt.Sprintf("data.fields[%d]", i)
		name := f["name"].(string)
		if err := validateIdentifier(path+".name", name); err != nil {
			return err
		}
		if seen[name] {
			return fmt.Errorf("%s.name: duplicate field", path)
		}
		seen[name] = true
		if err := validateDataField(f); err != nil {
			return fmt.Errorf("%s.%w", path, err)
		}
		if f["deprecatedAt"] == nil {
			fields[name] = f
		}
	}
	if data["primaryKey"] != "id" || fields["id"] == nil {
		return fmt.Errorf("data.primaryKey: expected an active id field")
	}
	indexes := map[string]bool{}
	for i, raw := range data["indexes"].([]any) {
		index := raw.(schemaObject)
		path := fmt.Sprintf("data.indexes[%d]", i)
		name := index["name"].(string)
		if err := validateIdentifier(path+".name", name); err != nil {
			return err
		}
		if indexes[name] || name == data["resource"] {
			return fmt.Errorf("%s.name: duplicate relation name", path)
		}
		indexes[name] = true
		schemaDefault(index, "unique", false)
		if err := fields.validateColumns(path+".columns", index["columns"].([]any)); err != nil {
			return err
		}
	}
	return nil
}

func validWidget(kind, widget any) bool {
	switch widget {
	case "input", "phone_mask":
		return kind == "text"
	case "textarea":
		return kind == "text" || kind == "longtext" || kind == "json"
	case "number_input":
		return kind == "integer" || kind == "decimal"
	case "switch":
		return kind == "boolean"
	case "select", "badge":
		return kind == "enum"
	case "date_picker":
		return kind == "date"
	case "datetime_picker":
		return kind == "datetime"
	}
	return false
}

func validOperator(kind, operator any) bool {
	switch operator {
	case "eq", "in":
		return kind != "json"
	case "ilike":
		return kind == "text" || kind == "longtext"
	case "gte_lte":
		return kind == "integer" || kind == "decimal"
	case "date_range":
		return kind == "date" || kind == "datetime"
	}
	return false
}

func validFormatter(kind, formatter any) bool {
	switch formatter {
	case "plain":
		return true
	case "badge":
		return kind == "enum"
	case "date", "datetime":
		return kind == formatter
	case "currency":
		return kind == "integer" || kind == "decimal"
	case "boolean_tag":
		return kind == "boolean"
	}
	return false
}

func (fields activeFields) validateView(view schemaObject) error {
	schemaDefault(view, "pageSize", float64(20))
	schemaDefault(view, "filters", []any{})
	if sort, ok := view["defaultSort"].(schemaObject); ok && fields[sort["field"].(string)] == nil {
		return fmt.Errorf("view.defaultSort.field: expected an active field")
	}
	hasVisible := false
	for i, raw := range view["columns"].([]any) {
		col := raw.(schemaObject)
		f := fields[col["field"].(string)]
		if f == nil {
			return fmt.Errorf("view.columns[%d].field: expected an active field", i)
		}
		schemaDefault(col, "width", "auto")
		schemaDefault(col, "sortable", false)
		schemaDefault(col, "formatter", "plain")
		schemaDefault(col, "visible", true)
		if col["visible"] == true {
			hasVisible = true
		}
		if !validFormatter(f["type"], col["formatter"]) {
			return fmt.Errorf("view.columns[%d].formatter: incompatible field type", i)
		}
	}
	if !hasVisible {
		return fmt.Errorf("view.columns: expected at least one visible column")
	}
	for i, raw := range view["filters"].([]any) {
		filter := raw.(schemaObject)
		f := fields[filter["field"].(string)]
		if f == nil {
			return fmt.Errorf("view.filters[%d].field: expected an active field", i)
		}
		if !validOperator(f["type"], filter["operator"]) {
			return fmt.Errorf("view.filters[%d].operator: incompatible field type", i)
		}
		if !validWidget(f["type"], filter["widget"]) {
			return fmt.Errorf("view.filters[%d].widget: incompatible field type", i)
		}
	}
	form := view["form"].(schemaObject)
	schemaDefault(form, "mode", "drawer")
	for i, raw := range form["sections"].([]any) {
		for j, item := range raw.(schemaObject)["fields"].([]any) {
			path := fmt.Sprintf("view.form.sections[%d].fields[%d]", i, j)
			input := item.(schemaObject)
			f := fields[input["field"].(string)]
			if f == nil {
				return fmt.Errorf("%s.field: expected an active field", path)
			}
			schemaDefault(input, "colSpan", float64(1))
			schemaDefault(input, "readonlyOnEdit", false)
			schemaDefault(input, "hiddenInCreate", false)
			if f["systemManaged"] == true && (input["readonlyOnEdit"] != true || input["hiddenInCreate"] != true) {
				return fmt.Errorf("%s.field: system fields cannot be writable", path)
			}
			if !validWidget(f["type"], input["widget"]) {
				return fmt.Errorf("%s.widget: incompatible field type", path)
			}
		}
	}
	return nil
}

func (fields activeFields) validateActions(action schemaObject) error {
	seen := map[string]bool{}
	for i, raw := range action["actions"].([]any) {
		item := raw.(schemaObject)
		path := fmt.Sprintf("action.actions[%d]", i)
		id := item["id"].(string)
		if seen[id] {
			return fmt.Errorf("%s.id: duplicate action", path)
		}
		seen[id] = true
		schemaDefault(item, "enabled", true)
		schemaDefault(item, "variant", "outline")
		handler := item["handler"].(schemaObject)
		var verb, scope string
		switch handler["kind"] {
		case "builtin_crud":
			switch handler["operation"] {
			case "create":
				verb, scope = "create", "toolbar"
			case "edit":
				verb, scope = "update", "row"
			case "delete":
				verb, scope = "delete", "row"
			default:
				return fmt.Errorf("%s.handler.operation: unsupported operation", path)
			}
		case "builtin_export":
			verb, scope = "export", "toolbar"
			schemaDefault(handler, "format", "xlsx")
			schemaDefault(handler, "asyncThresholdRows", float64(5000))
			if handler["format"] != "xlsx" {
				return fmt.Errorf("%s.handler.format: unsupported export format", path)
			}
			if columns, ok := handler["columns"].([]any); ok {
				if err := fields.validateColumns(path+".handler.columns", columns); err != nil {
					return err
				}
			}
		default:
			return fmt.Errorf("%s.handler.kind: unsupported handler", path)
		}
		if item["scope"] != scope {
			return fmt.Errorf("%s.scope: incompatible action scope", path)
		}
		if item["permission"] != "app:"+action["resource"].(string)+":"+verb {
			return fmt.Errorf("%s.permission: inconsistent action permission", path)
		}
	}
	return nil
}
