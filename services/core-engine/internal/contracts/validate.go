// Package contracts validates JSON payloads before service-level authorization.
package contracts

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

type Validator struct {
	name   string
	schema *jsonschema.Schema
}

func Compile(name string, document []byte) (*Validator, error) {
	var raw any
	if err := json.Unmarshal(document, &raw); err != nil {
		return nil, err
	}
	compiler := jsonschema.NewCompiler()
	compiler.DefaultDraft(jsonschema.Draft7)
	compiler.AssertFormat()
	if err := compiler.AddResource("schema.json", raw); err != nil {
		return nil, err
	}
	schema, err := compiler.Compile("schema.json")
	if err != nil {
		return nil, err
	}
	return &Validator{name, schema}, nil
}

type object = map[string]any

// ValidateStructure checks only Draft 7. Registry performs its own path-aware
// semantic checks across all three layers after each structure is valid.
func (v *Validator) ValidateStructure(payload object) error {
	return v.schema.Validate(payload)
}

// Validate accepts the JSON data model produced by json.Unmarshal.
func (v *Validator) Validate(payload object) error {
	if err := v.ValidateStructure(payload); err != nil {
		return err
	}
	if err := checkNames(payload); err != nil {
		return err
	}
	switch v.name {
	case "rollback-proposal-input":
		if payload["targetRevision"].(float64) >= payload["baseRevision"].(float64) {
			return fmt.Errorf("targetRevision must precede baseRevision")
		}
	case "create-proposal-input":
		ops := payload["operations"].([]any)
		resource := payload["resource"].(string)
		for i, raw := range ops {
			op := raw.(object)
			create := op["op"] == "create_resource"
			if create != (payload["baseRevision"] == float64(0)) {
				return fmt.Errorf("operations[%d]: invalid base revision", i)
			}
			if create {
				data := op["dataSchema"].(object)
				if len(ops) != 1 || data["resource"] != resource || data["revision"] != float64(0) {
					return fmt.Errorf("operations[%d]: invalid create", i)
				}
			}
			if op["op"] == "reorder_view_columns" {
				seen := map[string]bool{}
				for _, rawField := range op["fields"].([]any) {
					name := rawField.(string)
					if seen[name] || strings.HasPrefix(name, "sys_") || strings.HasPrefix(name, "pg_") {
						return fmt.Errorf("operations[%d]: invalid column order", i)
					}
					seen[name] = true
				}
			}
			if op["op"] == "mount_action" {
				action := op["action"].(object)
				h := action["handler"].(object)
				verb := ""
				switch h["kind"] {
				case "builtin_export":
					if h["format"] == nil || h["format"] == "xlsx" {
						verb = "export"
					}
				case "builtin_crud":
					verb = map[string]string{"create": "create", "edit": "update", "delete": "delete"}[h["operation"].(string)]
				}
				if verb == "" || action["scope"] == "batch" || action["permission"] != "app:"+resource+":"+verb {
					return fmt.Errorf("operations[%d]: invalid action", i)
				}
			}
		}
	}
	return nil
}

// These Zod refinements are not represented in Draft 7.
func checkNames(value any) error {
	switch x := value.(type) {
	case []any:
		for _, item := range x {
			if err := checkNames(item); err != nil {
				return err
			}
		}
	case object:
		if x["type"] == "enum" {
			validation, _ := x["validation"].(object)
			if validation["enumOptions"] == nil {
				return fmt.Errorf("enumOptions required")
			}
		}
		if fields, ok := x["fields"].([]any); ok {
			seen := map[string]bool{}
			for _, raw := range fields {
				field, _ := raw.(object)
				if name, ok := field["name"].(string); ok {
					if seen[name] {
						return fmt.Errorf("duplicate field %s", name)
					}
					seen[name] = true
				}
			}
		}
		for k, val := range x {
			switch k {
			case "resource", "name", "field", "fieldName", "primaryKey", "foreignKey", "targetResource", "columns":
				names, ok := val.([]any)
				if !ok {
					names = []any{val}
				}
				for _, raw := range names {
					if s, ok := raw.(string); ok && (strings.HasPrefix(s, "sys_") || strings.HasPrefix(s, "pg_")) {
						return fmt.Errorf("reserved %s", k)
					}
				}
			}
			if err := checkNames(val); err != nil {
				return err
			}
		}
	}
	return nil
}
