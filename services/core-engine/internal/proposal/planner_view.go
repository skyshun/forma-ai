package proposal

import (
	"fmt"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
)

func derive(data element) (registry.Snapshot, error) {
	fields := data["fields"].([]any)
	for _, raw := range fields {
		if raw.(element)["deprecatedAt"] != nil {
			return registry.Snapshot{}, fmt.Errorf("cannot create deprecated fields")
		}
	}
	if lookup(fields, "name", "id") == nil {
		id := element{"name": "id", "type": "text", "label": "ID", "systemManaged": true,
			"validation": element{"required": true, "unique": true}}
		fields = append([]any{id}, fields...)
	}
	if lookup(fields, "name", "created_at") == nil {
		fields = append(fields, element{"name": "created_at", "type": "datetime", "label": "创建时间", "systemManaged": true})
	}
	data["fields"] = fields
	resource := data["resource"].(string)
	view := element{"schemaVersion": "1.0", "resource": resource, "layout": "standard_crud_table",
		"defaultSort": element{"field": "created_at", "direction": "desc"},
		"columns":     []any{}, "filters": []any{}, "form": element{"sections": []any{}}}
	for _, raw := range fields {
		deriveField(view, raw.(element))
	}
	action := element{"schemaVersion": "1.0", "resource": resource, "actions": []any{
		crudAction(resource, "create", "新增", "toolbar", "create"),
		crudAction(resource, "edit", "编辑", "row", "update"),
		crudAction(resource, "delete", "删除", "row", "delete"),
	}}
	return registry.Snapshot{Data: data, View: view, Action: action}, nil
}

func crudAction(resource, operation, label, scope, verb string) element {
	action := element{"id": operation, "label": label, "scope": scope, "permission": "app:" + resource + ":" + verb,
		"handler": element{"kind": "builtin_crud", "operation": operation}}
	if operation == "delete" {
		action["variant"] = "destructive"
		action["confirm"] = element{"enabled": true, "title": "确认删除这条记录？"}
	}
	return action
}

func deriveField(view, field element) {
	widget, formatter, operator := "input", "plain", "ilike"
	switch field["type"] {
	case "longtext":
		widget = "textarea"
	case "json":
		widget, operator = "textarea", ""
	case "enum":
		widget, formatter, operator = "select", "badge", "eq"
	case "boolean":
		widget, formatter, operator = "switch", "boolean_tag", "eq"
	case "integer", "decimal":
		widget, operator = "number_input", "gte_lte"
	case "date":
		widget, formatter, operator = "date_picker", "date", "date_range"
	case "datetime":
		widget, formatter, operator = "datetime_picker", "datetime", "date_range"
	}
	name := field["name"]
	column := element{"field": name, "formatter": formatter, "sortable": field["type"] != "json"}
	view["columns"] = append(view["columns"].([]any), column)
	if field["systemManaged"] == true {
		return
	}
	if operator != "" {
		filter := element{"field": name, "operator": operator, "widget": widget}
		view["filters"] = append(view["filters"].([]any), filter)
	}
	form := view["form"].(element)
	sections := form["sections"].([]any)
	if len(sections) == 0 {
		sections = []any{element{"title": "基本信息", "fields": []any{}}}
		form["sections"] = sections
	}
	section := sections[0].(element)
	section["fields"] = append(section["fields"].([]any), element{"field": name, "widget": widget})
}
