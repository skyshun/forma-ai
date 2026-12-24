// Package exportsvc validates bound export delegations and streams bounded read-only rows.
package exportsvc

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/ddl"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	MaxSyncRows = 5000
	BatchSize   = 250
)

var (
	invalidFilter = status.Error(codes.InvalidArgument, "invalid export filter")
	invalidSort   = status.Error(codes.InvalidArgument, "invalid export sort")
	denied        = status.Error(codes.PermissionDenied, "export access denied")
	notFound      = status.Error(codes.NotFound, "export action not found")
	likeEscape    = strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_")
)

type exportSpec struct {
	table      string
	display    string
	maxRows    int
	columns    []*pb.ExportColumn
	projection string
	where      string
	order      string
	args       []any
}

// FilterHash computes the canonical SHA-256 digest bound into export delegations.
func FilterHash(sortField, sortDir string, filtersJSON []byte) string {
	raw := filtersJSON
	if len(raw) == 0 {
		raw = []byte("[]")
	}
	h := sha256.New()
	h.Write([]byte(sortField))
	h.Write([]byte{'\n'})
	h.Write([]byte(sortDir))
	h.Write([]byte{'\n'})
	h.Write(raw)
	return hex.EncodeToString(h.Sum(nil))
}

func buildExportSpec(req *pb.StreamExportRequest, snap registry.Snapshot, p gateway.Principal) (exportSpec, error) {
	action, handler, err := findExportAction(req.Resource, req.ActionId, snap.Action)
	if err != nil {
		return exportSpec{}, err
	}
	_ = action

	active := make(map[string]map[string]any)
	filterable := make(map[string]map[string]any)
	exportable := make(map[string]map[string]any)
	var exportOrder []string
	rawFields, _ := snap.Data["fields"].([]any)
	for _, raw := range rawFields {
		f, _ := raw.(map[string]any)
		if f == nil || f["deprecatedAt"] != nil {
			continue
		}
		name, _ := f["name"].(string)
		if name == "" {
			continue
		}
		active[name] = f
		key, _ := f["permissionKey"].(string)
		if p.AllowsFieldNamed(req.Resource, name, "filter", key) {
			filterable[name] = f
		}
		if p.AllowsFieldNamed(req.Resource, name, "export", key) {
			exportable[name] = f
			exportOrder = append(exportOrder, name)
		}
	}

	var colNames []string
	if rawCols, ok := handler["columns"].([]any); ok {
		if len(rawCols) == 0 {
			return exportSpec{}, denied
		}
		seen := make(map[string]bool, len(rawCols))
		for _, item := range rawCols {
			name, _ := item.(string)
			if name == "" || seen[name] || active[name] == nil {
				return exportSpec{}, status.Error(codes.FailedPrecondition, "export action references unavailable field")
			}
			if exportable[name] == nil {
				return exportSpec{}, denied
			}
			seen[name] = true
			colNames = append(colNames, name)
		}
	} else {
		if len(exportOrder) == 0 {
			return exportSpec{}, denied
		}
		colNames = exportOrder
	}

	columns := make([]*pb.ExportColumn, 0, len(colNames))
	projections := make([]string, 0, len(colNames))
	for _, name := range colNames {
		f := exportable[name]
		kind, _ := f["type"].(string)
		label, _ := f["label"].(string)
		if strings.TrimSpace(label) == "" {
			label = name
		}
		enumLabels := extractEnumLabels(f)
		columns = append(columns, &pb.ExportColumn{
			Key:        name,
			Label:      label,
			Type:       kind,
			EnumLabels: enumLabels,
		})
		projections = append(projections, formatColumnExpr(name, kind, p.FieldMask(req.Resource, name)))
	}

	maxRows := MaxSyncRows
	if rawLimit, ok := handler["asyncThresholdRows"].(float64); ok && rawLimit >= 1 && rawLimit < MaxSyncRows {
		maxRows = int(rawLimit)
	}

	where, order, args, err := buildFilterAndOrder(req, filterable, snap.View)
	if err != nil {
		return exportSpec{}, err
	}
	rowWhere, rowArgs, err := p.RowFilterSQL(req.Resource, "export", "src", active, len(args))
	if err != nil {
		return exportSpec{}, err
	}
	if rowWhere != "" {
		where += " AND " + rowWhere
		args = append(args, rowArgs...)
	}

	display, _ := snap.Data["displayName"].(string)
	if strings.TrimSpace(display) == "" {
		display = req.Resource
	}
	return exportSpec{
		table:      pgx.Identifier{"app_data", req.Resource}.Sanitize(),
		display:    display,
		maxRows:    maxRows,
		columns:    columns,
		projection: strings.Join(projections, ", "),
		where:      where,
		order:      order,
		args:       args,
	}, nil
}

func findExportAction(resource, actionID string, actionSchema map[string]any) (map[string]any, map[string]any, error) {
	items, _ := actionSchema["actions"].([]any)
	for _, raw := range items {
		item, _ := raw.(map[string]any)
		if item == nil || item["id"] != actionID {
			continue
		}
		if item["enabled"] == false {
			return nil, nil, status.Error(codes.FailedPrecondition, "export action disabled")
		}
		handler, _ := item["handler"].(map[string]any)
		if handler == nil || handler["kind"] != "builtin_export" || item["scope"] != "toolbar" {
			return nil, nil, status.Error(codes.FailedPrecondition, "action is not a synchronous xlsx export")
		}
		if format, _ := handler["format"].(string); format != "" && format != "xlsx" {
			return nil, nil, status.Error(codes.FailedPrecondition, "unsupported export format")
		}
		if perm, _ := item["permission"].(string); perm != "app:"+resource+":export" {
			return nil, nil, denied
		}
		return item, handler, nil
	}
	return nil, nil, notFound
}

func extractEnumLabels(field map[string]any) map[string]string {
	rules, _ := field["validation"].(map[string]any)
	opts, _ := rules["enumOptions"].([]any)
	if len(opts) == 0 {
		return nil
	}
	out := make(map[string]string, len(opts))
	for _, raw := range opts {
		opt, _ := raw.(map[string]any)
		if opt == nil {
			continue
		}
		val, _ := opt["value"].(string)
		label, _ := opt["label"].(string)
		if val != "" {
			if label == "" {
				label = val
			}
			out[val] = label
		}
	}
	return out
}

func formatColumnExpr(name, kind string, mask gateway.MaskStrategy) string {
	id := pgx.Identifier{name}.Sanitize()
	col := "src." + id
	if mask != gateway.MaskNone {
		return gateway.MaskColumnSQL(col, mask) + " AS " + id
	}
	switch kind {
	case "decimal":
		return col + "::text AS " + id
	case "date":
		return `to_char(` + col + `, 'YYYY-MM-DD') AS ` + id
	case "datetime":
		return `to_char(` + col + `, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ` + id
	default:
		return col + " AS " + id
	}
}

func buildFilterAndOrder(r *pb.StreamExportRequest, readable map[string]map[string]any, view map[string]any) (where, order string, args []any, err error) {
	order, err = exportOrder(r.SortField, r.SortDir, readable, view)
	if err != nil {
		return "", "", nil, err
	}
	var filters []map[string]json.RawMessage
	if len(r.FiltersJson) != 0 {
		if !validJSON(r.FiltersJson, 4) || json.Unmarshal(r.FiltersJson, &filters) != nil || filters == nil || len(filters) > 20 {
			return "", "", nil, invalidFilter
		}
	}
	conditions := []string{`src."deleted_at" IS NULL`}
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
		item, _ := raw.(map[string]any)
		if item != nil && item["field"] == name && item[key] == value {
			return true
		}
	}
	return false
}

func exportOrder(name, direction string, readable map[string]map[string]any, view map[string]any) (string, error) {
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
	order := "ORDER BY src." + pgx.Identifier{name}.Sanitize() + " " + direction
	if name != "id" {
		order += ", " + byID
	}
	return order, nil
}

func filterPredicate(name, op string, field map[string]any, raw json.RawMessage, args *[]any) (string, error) {
	col := "src." + pgx.Identifier{name}.Sanitize()
	bind := func(value json.RawMessage) (string, error) {
		param, arg, err := bindValue(field, value, len(*args)+1)
		if err != nil {
			return "", err
		}
		if op == "ilike" {
			arg = "%" + likeEscape.Replace(arg) + "%"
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
			if op != "in" && bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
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
			return "(" + strings.Join(parts, " AND ") + ")", nil
		}
	}
	return "", invalidFilter
}

func bindValue(field map[string]any, raw json.RawMessage, position int) (string, string, error) {
	kind, _ := field["type"].(string)
	sqlType := ddl.SQLType(kind)
	raw = bytes.TrimSpace(raw)
	if position < 1 || sqlType == "" || len(raw) == 0 || !utf8.Valid(raw) || kind == "json" || bytes.Equal(raw, []byte("null")) {
		return "", "", invalidFilter
	}
	placeholder := "$" + strconv.Itoa(position) + "::text::" + sqlType
	var value any
	var arg string
	switch kind {
	case "integer":
		var n int32
		if json.Unmarshal(raw, &n) != nil {
			return "", "", invalidFilter
		}
		value, arg = float64(n), strconv.FormatInt(int64(n), 10)
	case "boolean":
		var b bool
		if json.Unmarshal(raw, &b) != nil {
			return "", "", invalidFilter
		}
		value, arg = b, strconv.FormatBool(b)
	default:
		if json.Unmarshal(raw, &arg) != nil || strings.IndexByte(arg, 0) >= 0 {
			return "", "", invalidFilter
		}
		value = arg
	}
	if !registry.ValidValue(kind, value, nil) {
		return "", "", invalidFilter
	}
	return placeholder, arg, nil
}

func validJSON(raw []byte, maxDepth int) bool {
	if !utf8.Valid(raw) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var read func(int) bool
	read = func(depth int) bool {
		token, err := dec.Token()
		if err != nil {
			return false
		}
		delim, nested := token.(json.Delim)
		if !nested {
			return true
		}
		if depth >= maxDepth {
			return false
		}
		seen := make(map[string]bool)
		for dec.More() {
			if delim == '{' {
				key, err := dec.Token()
				name, ok := key.(string)
				if err != nil || !ok || seen[name] {
					return false
				}
				seen[name] = true
			}
			if !read(depth + 1) {
				return false
			}
		}
		_, err = dec.Token()
		return err == nil
	}
	if !read(0) {
		return false
	}
	_, err := dec.Token()
	return err == io.EOF
}
