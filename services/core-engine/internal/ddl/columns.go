package ddl

import (
	"fmt"
	"strconv"
	"strings"
)

var sqlTypes = map[string]string{
	"text": "text", "longtext": "text", "enum": "text", "integer": "integer", "decimal": "numeric",
	"boolean": "boolean", "date": "date", "datetime": "timestamptz", "json": "jsonb",
}

// SQLType is the shared allowlist for DDL and bound record parameters.
// An unsupported Data type has no SQL representation.
func SQLType(kind string) string { return sqlTypes[kind] }

func (f field) sqlType() string {
	if f.Name == "id" && f.Type != "text" || f.Name == "created_at" && f.Type != "datetime" {
		return ""
	}
	return SQLType(f.Type)
}

// PostgreSQL utility statements do not accept bind parameters for DEFAULT
// and CHECK. Always escape both delimiters and backslashes in E literals.
func literal(value any) (string, error) {
	switch x := value.(type) {
	case string:
		if strings.IndexByte(x, 0) >= 0 {
			return "", fmt.Errorf("NUL in SQL literal")
		}
		return "E'" + strings.NewReplacer("\\", "\\\\", "'", "''").Replace(x) + "'", nil
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64), nil
	case bool:
		return strconv.FormatBool(x), nil
	default:
		return "", fmt.Errorf("unsupported SQL literal")
	}
}

func (f field) definition(resource string) (string, error) {
	name := quote(f.Name)
	switch f.Name {
	case "id":
		return name + " text DEFAULT gen_random_uuid()::text CONSTRAINT " + quote(generated("pk", resource, "id")) + " PRIMARY KEY", nil
	case "created_at":
		return name + " timestamptz NOT NULL DEFAULT now()", nil
	}
	def := name + " " + f.sqlType()
	v := f.Validation
	if v.Required {
		def += " NOT NULL"
	}
	if f.DefaultValue != nil {
		value, err := literal(f.DefaultValue)
		if err != nil {
			return "", err
		}
		def += " DEFAULT " + value
	}
	// Regular expressions use RE2 in Go. Do not reinterpret them in the
	// PostgreSQL regex dialect. CRUD must apply the same Go validation.
	var conditions []string
	for _, bound := range []struct {
		expr, op string
		value    *float64
	}{
		{name, ">=", v.Min}, {name, "<=", v.Max},
		{"char_length(" + name + ")", ">=", v.MinLength}, {"char_length(" + name + ")", "<=", v.MaxLength},
	} {
		if bound.value != nil {
			conditions = append(conditions, bound.expr+" "+bound.op+" "+strconv.FormatFloat(*bound.value, 'f', -1, 64))
		}
	}
	if f.Type == "enum" {
		if len(v.EnumOptions) == 0 {
			return "", fmt.Errorf("empty enum")
		}
		var options []string
		for _, option := range v.EnumOptions {
			value, err := literal(option.Value)
			if err != nil {
				return "", err
			}
			options = append(options, value)
		}
		conditions = append(conditions, name+" IN ("+strings.Join(options, ", ")+")")
	}
	if len(conditions) > 0 {
		def += " CONSTRAINT " + quote(generated("check", resource, f.Name)) + " CHECK (" + strings.Join(conditions, " AND ") + ")"
	}
	return def, nil
}
