package registry

import (
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

func validateDataField(f schemaObject) error {
	schemaDefault(f, "index", false)
	schemaDefault(f, "systemManaged", false)
	schemaDefault(f, "validation", schemaObject{})
	v := f["validation"].(schemaObject)
	schemaDefault(v, "required", false)
	schemaDefault(v, "unique", false)

	switch f["name"] {
	case "ctid", "xmin", "xmax", "cmin", "cmax", "tableoid", "deleted_at", "row_version", "updated_at":
		return fmt.Errorf("name: reserved column")
	case "id", "created_at":
		if f["systemManaged"] != true {
			return fmt.Errorf("systemManaged: must be true for system columns")
		}
		for _, key := range []string{"permissionKey", "deprecatedAt", "defaultValue"} {
			if f[key] != nil {
				return fmt.Errorf("%s: not allowed on system columns", key)
			}
		}
		if f["name"] == "id" {
			if f["type"] != "text" {
				return fmt.Errorf("type: id must use text")
			}
			if v["required"] != true || v["unique"] != true {
				return fmt.Errorf("validation: id must be required and unique")
			}
		} else if f["type"] != "datetime" {
			return fmt.Errorf("type: created_at must use datetime")
		}
	default:
		if f["systemManaged"] == true {
			return fmt.Errorf("systemManaged: unknown system column")
		}
	}
	if stamp, ok := f["deprecatedAt"].(string); ok && !validTimestamp(stamp) {
		return fmt.Errorf("deprecatedAt: expected a UTC timestamp")
	}

	kind := f["type"].(string)
	for _, key := range []string{"minLength", "maxLength", "pattern"} {
		if v[key] != nil && kind != "text" && kind != "longtext" {
			return fmt.Errorf("validation.%s: expected a text field", key)
		}
	}
	for _, key := range []string{"min", "max"} {
		if v[key] != nil && kind != "integer" && kind != "decimal" {
			return fmt.Errorf("validation.%s: expected a numeric field", key)
		}
	}
	if v["min"] != nil && v["max"] != nil && v["min"].(float64) > v["max"].(float64) {
		return fmt.Errorf("validation.max: below min")
	}
	if v["minLength"] != nil && v["maxLength"] != nil && v["minLength"].(float64) > v["maxLength"].(float64) {
		return fmt.Errorf("validation.maxLength: below minLength")
	}
	if raw, ok := v["pattern"].(string); ok {
		if _, err := regexp.Compile(raw); err != nil {
			return fmt.Errorf("validation.pattern: invalid or unsupported regular expression")
		}
	}
	options, _ := v["enumOptions"].([]any)
	if (kind == "enum") != (len(options) > 0) {
		return fmt.Errorf("validation.enumOptions: only enum fields require options")
	}
	values := map[string]bool{}
	for i, raw := range options {
		option := raw.(schemaObject)
		schemaDefault(option, "tone", "default")
		value := option["value"].(string)
		if values[value] {
			return fmt.Errorf("validation.enumOptions[%d].value: duplicate option", i)
		}
		values[value] = true
	}
	if value, exists := f["defaultValue"]; exists && !ValidValue(kind, value, v) {
		return fmt.Errorf("defaultValue: incompatible with field type or constraints")
	}
	return nil
}

func validTimestamp(value string) bool {
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil && strings.HasSuffix(value, "Z")
}

var decimalLiteral = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?$`)

// Compare decimal strings without rounding their fractional part to float64.
func withinDecimalBounds(value string, v schemaObject) bool {
	if !decimalLiteral.MatchString(value) {
		return false
	}
	if v["min"] == nil && v["max"] == nil {
		return true
	}
	n, ok := new(big.Rat).SetString(value)
	if !ok {
		return false
	}
	for _, key := range []string{"min", "max"} {
		if limit, ok := v[key].(float64); ok {
			bound, _ := new(big.Rat).SetString(strconv.FormatFloat(limit, 'f', -1, 64))
			if (key == "min" && n.Cmp(bound) < 0) || (key == "max" && n.Cmp(bound) > 0) {
				return false
			}
		}
	}
	return true
}

// ValidValue checks defaults and record values against validated field rules.
// A nil rule set checks only the type, as needed for filter operands.
// JSON values use their serialized representation to preserve numeric precision.
func ValidValue(kind string, value any, v schemaObject) bool {
	if value == nil {
		return v["required"] != true
	}
	text, isText := value.(string)
	switch kind {
	case "text", "longtext":
		if pattern, ok := v["pattern"].(string); ok {
			if matched, err := regexp.MatchString(pattern, text); err != nil || !matched {
				return false
			}
		}
		length := float64(utf8.RuneCountInString(text))
		return isText && (v["minLength"] == nil || length >= v["minLength"].(float64)) &&
			(v["maxLength"] == nil || length <= v["maxLength"].(float64))
	case "enum":
		if v == nil {
			return isText
		}
		options, _ := v["enumOptions"].([]any)
		for _, option := range options {
			if option.(schemaObject)["value"] == text {
				return isText
			}
		}
		return false
	case "integer":
		n, ok := value.(float64)
		return ok && n == math.Trunc(n) && n >= math.MinInt32 && n <= math.MaxInt32 &&
			(v["min"] == nil || n >= v["min"].(float64)) && (v["max"] == nil || n <= v["max"].(float64))
	case "decimal":
		return isText && withinDecimalBounds(text, v)
	case "boolean":
		_, ok := value.(bool)
		return ok
	case "date":
		_, err := time.Parse(time.DateOnly, text)
		return err == nil
	case "datetime":
		return validTimestamp(text)
	case "json":
		return json.Valid([]byte(text))
	}
	return false
}
