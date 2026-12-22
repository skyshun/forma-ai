package crud

import (
	"bytes"
	"encoding/json"
	"strings"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var (
	invalidFilter = status.Error(codes.InvalidArgument, "invalid record filter")
	invalidSort   = status.Error(codes.InvalidArgument, "invalid record sort")
	likeEscape    = strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_")
)

// listQuery returns the same predicate for both the count and the page.
// The view determines which queries are supported, never who can read a field.
func listQuery(r *pb.ListRecordsRequest, readable map[string]map[string]any, view map[string]any) (where string, order string, args []any, err error) {
	order, err = listOrder(r.SortField, r.SortDir, readable, view)
	if err != nil {
		return "", "", nil, err
	}
	var filters []map[string]json.RawMessage
	if len(r.FiltersJson) != 0 {
		if json.Unmarshal(r.FiltersJson, &filters) != nil || filters == nil || len(filters) > 20 {
			return "", "", nil, invalidFilter
		}
	}
	conditions := []string{`"deleted_at" IS NULL`}
	for _, filter := range filters {
		var name, op string
		if len(filter) != 3 || json.Unmarshal(filter["field"], &name) != nil ||
			json.Unmarshal(filter["operator"], &op) != nil || filter["value"] == nil ||
			readable[name] == nil || !hasViewItem(view["filters"], name, "operator", op) {
			return "", "", nil, invalidFilter
		}
		expr, err := filterPredicate(name, op, readable[name], filter["value"], &args)
		if err != nil {
			return "", "", nil, err
		}
		conditions = append(conditions, expr)
	}
	return "WHERE " + strings.Join(conditions, " AND "), order, args, nil
}

func hasViewItem(items any, name, key string, value any) bool {
	list, _ := items.([]any)
	for _, raw := range list {
		item := raw.(map[string]any)
		if item["field"] == name && item[key] == value {
			return true
		}
	}
	return false
}

func listOrder(name, direction string, readable map[string]map[string]any, view map[string]any) (string, error) {
	const byID = `src."id" ASC`
	if name == "" {
		if direction != "" {
			return "", invalidSort
		}
		fallback, _ := view["defaultSort"].(map[string]any)
		name, _ = fallback["field"].(string)
		if readable[name] == nil {
			return "ORDER BY " + byID, nil
		}
		direction, _ = fallback["direction"].(string)
	} else if readable[name] == nil || !hasViewItem(view["columns"], name, "sortable", true) {
		return "", invalidSort
	}
	switch strings.ToLower(direction) {
	case "", "asc":
		direction = "ASC"
	case "desc":
		direction = "DESC"
	default:
		return "", invalidSort
	}
	// Sort by the native column, not the text alias used to serialize decimals.
	order := "ORDER BY src." + pgx.Identifier{name}.Sanitize() + " " + direction
	if name != "id" {
		order += ", " + byID
	}
	return order, nil
}

func filterPredicate(name, op string, field map[string]any, raw json.RawMessage, args *[]any) (string, error) {
	col := pgx.Identifier{name}.Sanitize()
	bind := func(value json.RawMessage) (string, error) {
		param, arg, err := bindValue(field, value, len(*args)+1, true)
		if err != nil {
			return "", err
		}
		if op == "ilike" {
			arg = "%" + likeEscape.Replace(arg.(string)) + "%"
		}
		*args = append(*args, arg)
		return param, nil
	}
	switch op {
	case "eq", "ilike":
		param, err := bind(raw)
		if err != nil {
			return "", err
		}
		if op == "ilike" {
			return col + " ILIKE " + param + " ESCAPE E'\\\\'", nil
		}
		return col + " = " + param, nil
	case "in", "gte_lte", "date_range":
		var values []json.RawMessage
		if json.Unmarshal(raw, &values) != nil || len(values) == 0 || len(values) > 100 ||
			(op != "in" && len(values) != 2) {
			return "", invalidFilter
		}
		var parts []string
		for i, value := range values {
			if op != "in" && bytes.Equal(value, []byte("null")) {
				continue
			}
			param, err := bind(value)
			if err != nil {
				return "", err
			}
			if op != "in" {
				param = col + []string{" >= ", " <= "}[i] + param
			}
			parts = append(parts, param)
		}
		if op == "in" {
			return col + " IN (" + strings.Join(parts, ", ") + ")", nil
		}
		if len(parts) != 0 {
			return strings.Join(parts, " AND "), nil
		}
	}
	return "", invalidFilter
}
