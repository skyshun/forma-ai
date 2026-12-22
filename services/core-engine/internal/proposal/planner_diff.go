package proposal

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"

	"github.com/forma-ai/forma/services/core-engine/internal/registry"
)

func describeChanges(current, target registry.Snapshot, rollback bool) (Changes, error) {
	changes := Changes{Target: target, Risk: "safe", Impact: "仅更新界面配置，业务数据保持不变。", Reversible: true}
	changes.Diff = map[string][]Change{
		"data":   listChanges("data.fields", "name", current.Data["fields"], target.Data["fields"]),
		"action": listChanges("action.actions", "id", current.Action["actions"], target.Action["actions"]),
		"view":   listChanges("view.columns", "field", current.View["columns"], target.View["columns"]),
	}
	changes.Diff["data"] = append(changes.Diff["data"], listChanges("data.indexes", "name", current.Data["indexes"], target.Data["indexes"])...)
	view := append(changes.Diff["view"], listChanges("view.filters", "field", current.View["filters"], target.View["filters"])...)
	for _, key := range []string{"defaultSort", "pageSize", "layout", "form"} {
		if !reflect.DeepEqual(current.View[key], target.View[key]) {
			view = append(view, change("view."+key, current.View[key], target.View[key]))
			if key == "form" {
				view = append(view, listChanges("view.form.fields", "field", formFields(current.View), formFields(target.View))...)
			}
		}
	}
	changes.Diff["view"] = view
	if current.Data == nil {
		changes.Diff["data"] = append([]Change{change("data.displayName", nil, target.Data["displayName"])}, changes.Diff["data"]...)
		if desc := target.Data["description"]; desc != nil {
			changes.Diff["data"] = append(changes.Diff["data"], change("data.description", nil, desc))
		}
		changes.Risk = "warning"
		changes.Impact = "新建业务表并发布三层配置。配置回退不会删除业务表。"
		changes.Reversible = false
		return changes, nil
	}
	if len(changes.Diff["data"])+len(view)+len(changes.Diff["action"]) == 0 {
		return Changes{}, fmt.Errorf("proposal does not change the current configuration")
	}
	if len(changes.Diff["action"]) > 0 {
		changes.Risk = "warning"
		changes.Impact = "更新可用操作，执行时仍须校验用户权限。"
	}
	if len(changes.Diff["data"]) > 0 {
		changes.Risk = "warning"
		changes.Impact = "新增可空字段，已有记录保留，配置回退只停用新增字段。"
	}
	if rollback {
		changes.Risk = "warning"
		changes.Impact = "以历史配置发布新版本，保留物理列和当前业务数据。"
	}
	before := current.Data["fields"].([]any)
	for i, raw := range target.Data["fields"].([]any) {
		if raw.(element)["deprecatedAt"] == nil {
			continue
		}
		if i >= len(before) {
			return Changes{}, fmt.Errorf("cannot add and deactivate a column in one proposal")
		}
		if before[i].(element)["deprecatedAt"] == nil {
			changes.Risk = "breaking"
			changes.Impact = "停用字段并移除界面引用，保留物理列和已有数据，新记录不再写入该列。"
		}
	}
	return changes, nil
}

func formFields(view element) []any {
	form, _ := view["form"].(element)
	sections, _ := form["sections"].([]any)
	var fields []any
	for _, raw := range sections {
		fields = append(fields, raw.(element)["fields"].([]any)...)
	}
	return fields
}

// Name-based comparisons keep a removal from making every following item
// look modified. Preserve schema order for a deterministic approval digest.
func listChanges(path, key string, before, after any) []Change {
	previous, _ := before.([]any)
	next, _ := after.([]any)
	index := func(items []any) (map[string]element, []string) {
		byID := make(map[string]element, len(items))
		order := make([]string, 0, len(items))
		count := make(map[string]int)
		for _, raw := range items {
			obj := raw.(element)
			id := obj[key].(string)
			// A saved view can reference a field more than once.
			count[id]++
			if count[id] > 1 {
				id = fmt.Sprintf("%s[%d]", id, count[id]-1)
			}
			byID[id] = obj
			order = append(order, id)
		}
		return byID, order
	}
	old, oldIDs := index(previous)
	updated, newIDs := index(next)
	diff := []Change{}
	var oldOrder, newOrder []string
	for _, id := range newIDs {
		obj := updated[id]
		if old[id] == nil {
			diff = append(diff, change(path+"."+id, nil, obj))
		} else {
			newOrder = append(newOrder, id)
			if !reflect.DeepEqual(old[id], obj) {
				diff = append(diff, change(path+"."+id, old[id], obj))
			}
		}
	}
	for _, id := range oldIDs {
		if updated[id] == nil {
			diff = append(diff, change(path+"."+id, old[id], nil))
		} else {
			oldOrder = append(oldOrder, id)
		}
	}
	if !reflect.DeepEqual(oldOrder, newOrder) {
		diff = append(diff, Change{Path: path, Kind: "modify", Description: "调整顺序 " + strings.Join(newIDs, "、")})
	}
	return diff
}

func change(path string, from, to any) Change {
	verb, kind := "修改", "modify"
	switch {
	case from == nil:
		verb, kind = "新增", "add"
	case to == nil:
		verb, kind = "移除", "remove"
	default:
		prev, _ := from.(element)
		next, _ := to.(element)
		switch {
		case next["deprecatedAt"] != nil && prev["deprecatedAt"] == nil:
			verb = "停用"
		case next["deprecatedAt"] == nil && prev["deprecatedAt"] != nil:
			verb = "恢复"
		case next["enabled"] == false && prev["enabled"] == true:
			verb = "禁用"
		case next["enabled"] == true && prev["enabled"] == false:
			verb = "启用"
		}
	}
	desc := verb + " " + path
	before, _ := from.(element)
	after, _ := to.(element)
	// Human reviewers can see the material settings even for a SQL-free patch.
	var details []string
	for _, key := range []string{"label", "type", "permissionKey", "validation", "defaultValue", "index", "systemManaged",
		"field", "direction", "widget", "operator", "placeholder", "width", "visible", "sortable", "formatter",
		"permission", "scope", "enabled", "handler", "icon", "variant", "confirm", "columns", "unique",
		"mode", "colSpan", "readonlyOnEdit", "hiddenInCreate"} {
		if !reflect.DeepEqual(before[key], after[key]) && to != nil {
			value, _ := json.Marshal(after[key])
			details = append(details, key+"="+string(value))
		}
	}
	if to != nil && after == nil {
		details = append(details, fmt.Sprint(to))
	}
	if path == "view.defaultSort" && to == nil {
		details = append(details, fmt.Sprint(before["field"]))
	}
	if len(details) > 0 {
		desc += "（" + strings.Join(details, "，") + "）"
	}
	return Change{Path: path, Kind: kind, Description: desc}
}
