// Package readquery validates, compiles, and executes bounded read-only single-table plans.
package readquery

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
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
	MaxLimit     = 500
	DefaultLimit = 100
	MaxFilters   = 20
	MaxSelect    = 20
	MaxGroupBy   = 4
	MaxMetrics   = 8
	MaxSort      = 4
	MaxPlanBytes = 32 << 10
)

var (
	aliasPattern = regexp.MustCompile("^[a-z][a-z0-9_]{1,62}$")
	likeEscape   = strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_")
	denied       = status.Error(codes.PermissionDenied, "query field access denied")
)

type Plan struct {
	Select  []string       `json:"select"`
	Filters []FilterClause `json:"filters"`
	GroupBy []string       `json:"groupBy"`
	Metrics []MetricSpec   `json:"metrics"`
	Sort    []SortClause   `json:"sort"`
	Limit   *int           `json:"limit"`
}

type FilterClause struct {
	Field    string          `json:"field"`
	Operator string          `json:"operator"`
	Value    json.RawMessage `json:"value"`
}

type MetricSpec struct {
	Op    string `json:"op"`
	Field string `json:"field"`
	Alias string `json:"alias"`
	Label string `json:"label"`
}

type SortClause struct {
	Field     string `json:"field"`
	Direction string `json:"direction"`
}

type compiledPlan struct {
	sql     string
	args    []any
	columns []*pb.QueryColumn
	limit   int
}

func semanticErr(msg string) error {
	return status.Error(codes.InvalidArgument, msg)
}

func compilePlan(resource string, data map[string]any, p gateway.Principal, raw []byte) (compiledPlan, error) {
	if len(raw) == 0 || len(raw) > MaxPlanBytes || !validJSON(raw, 6) {
		return compiledPlan{}, semanticErr("invalid query plan JSON")
	}
	var plan Plan
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&plan); err != nil {
		return compiledPlan{}, semanticErr("invalid query plan structure")
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return compiledPlan{}, semanticErr("invalid query plan structure")
	}

	active, readable, filterable := indexFields(resource, data, p)

	// Check authorization for every referenced active field BEFORE returning
	// any semantic error, so unauthorized access always terminates immediately.
	if err := checkPermissions(plan, active, readable, filterable); err != nil {
		return compiledPlan{}, err
	}

	limit := DefaultLimit
	if plan.Limit != nil {
		if *plan.Limit < 1 || *plan.Limit > MaxLimit {
			return compiledPlan{}, semanticErr("limit must be between 1 and 500")
		}
		limit = *plan.Limit
	}
	if len(plan.Filters) > MaxFilters {
		return compiledPlan{}, semanticErr("too many filters")
	}
	if len(plan.Sort) > MaxSort {
		return compiledPlan{}, semanticErr("too many sort clauses")
	}

	var args []any
	where, err := buildWhere(plan.Filters, filterable, &args)
	if err != nil {
		return compiledPlan{}, err
	}
	rowWhere, rowArgs, err := p.RowFilterSQL(resource, "read", "src", active, len(args))
	if err != nil {
		return compiledPlan{}, err
	}
	if rowWhere != "" {
		where += " AND " + rowWhere
		args = append(args, rowArgs...)
	}
	table := pgx.Identifier{"app_data", resource}.Sanitize()
	isAggregate := len(plan.Metrics) > 0 || len(plan.GroupBy) > 0
	if !isAggregate {
		return compileDetail(resource, p, table, plan, readable, filterable, where, args, limit)
	}
	return compileAggregate(table, plan, filterable, where, args, limit)
}

func indexFields(resource string, data map[string]any, p gateway.Principal) (active, readable, filterable map[string]map[string]any) {
	active = make(map[string]map[string]any)
	readable = make(map[string]map[string]any)
	filterable = make(map[string]map[string]any)
	rawFields, _ := data["fields"].([]any)
	for _, item := range rawFields {
		f, _ := item.(map[string]any)
		if f == nil || f["deprecatedAt"] != nil {
			continue
		}
		name, _ := f["name"].(string)
		if name == "" {
			continue
		}
		active[name] = f
		key, _ := f["permissionKey"].(string)
		if p.AllowsFieldNamed(resource, name, "read", key) {
			readable[name] = f
		}
		if p.AllowsFieldNamed(resource, name, "filter", key) {
			filterable[name] = f
		}
	}
	return active, readable, filterable
}

func checkPermissions(plan Plan, active, readable, filterable map[string]map[string]any) error {
	checkRead := func(name string) error {
		if active[name] != nil && readable[name] == nil {
			return denied
		}
		return nil
	}
	checkFilter := func(name string) error {
		if active[name] != nil && filterable[name] == nil {
			return denied
		}
		return nil
	}
	for _, f := range plan.Select {
		if err := checkRead(f); err != nil {
			return err
		}
	}
	for _, flt := range plan.Filters {
		if err := checkFilter(flt.Field); err != nil {
			return err
		}
	}
	for _, g := range plan.GroupBy {
		if err := checkFilter(g); err != nil {
			return err
		}
	}
	metricAliases := make(map[string]bool, len(plan.Metrics))
	for _, m := range plan.Metrics {
		if m.Alias != "" {
			metricAliases[m.Alias] = true
		}
		if m.Field != "" && m.Field != "*" {
			if err := checkFilter(m.Field); err != nil {
				return err
			}
		}
	}
	for _, s := range plan.Sort {
		if len(plan.Metrics) > 0 && metricAliases[s.Field] {
			continue
		}
		if err := checkFilter(s.Field); err != nil {
			return err
		}
	}
	return nil
}

func compileDetail(resource string, p gateway.Principal, table string, plan Plan, readable, filterable map[string]map[string]any, where string, args []any, limit int) (compiledPlan, error) {
	if len(plan.Select) == 0 || len(plan.Select) > MaxSelect {
		return compiledPlan{}, semanticErr("detail query requires 1 to 20 select fields")
	}
	seen := make(map[string]bool, len(plan.Select))
	projections := make([]string, 0, len(plan.Select))
	columns := make([]*pb.QueryColumn, 0, len(plan.Select))
	for _, name := range plan.Select {
		f := readable[name]
		if f == nil {
			return compiledPlan{}, semanticErr("unknown or deprecated select field")
		}
		if seen[name] {
			return compiledPlan{}, semanticErr("duplicate select field")
		}
		seen[name] = true
		kind, _ := f["type"].(string)
		projections = append(projections, formatColumnExpr(name, kind, p.FieldMask(resource, name)))
		columns = append(columns, &pb.QueryColumn{
			Key:   name,
			Label: fieldLabel(f, name),
			Type:  kind,
		})
	}
	orderParts := make([]string, 0, len(plan.Sort)+1)
	hasID := false
	sortSeen := make(map[string]bool, len(plan.Sort))
	for _, s := range plan.Sort {
		f := filterable[s.Field]
		if f == nil {
			return compiledPlan{}, semanticErr("unknown or deprecated sort field")
		}
		if f["type"] == "json" {
			return compiledPlan{}, semanticErr("json field cannot be sorted")
		}
		if sortSeen[s.Field] {
			return compiledPlan{}, semanticErr("duplicate sort field")
		}
		sortSeen[s.Field] = true
		dir, err := sortDir(s.Direction)
		if err != nil {
			return compiledPlan{}, err
		}
		orderParts = append(orderParts, "src."+pgx.Identifier{s.Field}.Sanitize()+" "+dir)
		if s.Field == "id" {
			hasID = true
		}
	}
	if !hasID {
		orderParts = append(orderParts, `src."id" ASC`)
	}
	args = append(args, int64(limit+1))
	query := fmt.Sprintf(
		"SELECT row_to_json(t.*) FROM (SELECT %s FROM %s AS src %s ORDER BY %s LIMIT $%d) AS t",
		strings.Join(projections, ", "),
		table,
		where,
		strings.Join(orderParts, ", "),
		len(args),
	)
	return compiledPlan{sql: query, args: args, columns: columns, limit: limit}, nil
}

func compileAggregate(table string, plan Plan, readable map[string]map[string]any, where string, args []any, limit int) (compiledPlan, error) {
	if len(plan.Metrics) == 0 || len(plan.Metrics) > MaxMetrics {
		return compiledPlan{}, semanticErr("aggregate query requires 1 to 8 metrics")
	}
	if len(plan.GroupBy) > MaxGroupBy {
		return compiledPlan{}, semanticErr("too many groupBy fields")
	}

	groupSet := make(map[string]bool, len(plan.GroupBy))
	groupExprs := make([]string, 0, len(plan.GroupBy))
	projections := make([]string, 0, len(plan.GroupBy)+len(plan.Metrics))
	columns := make([]*pb.QueryColumn, 0, len(plan.GroupBy)+len(plan.Metrics))
	sortExprs := make(map[string]string, len(plan.GroupBy)+len(plan.Metrics))
	usedKeys := make(map[string]bool, len(plan.GroupBy)+len(plan.Metrics))

	for _, name := range plan.GroupBy {
		f := readable[name]
		if f == nil {
			return compiledPlan{}, semanticErr("unknown or deprecated groupBy field")
		}
		if groupSet[name] {
			return compiledPlan{}, semanticErr("duplicate groupBy field")
		}
		kind, _ := f["type"].(string)
		if kind == "json" || kind == "longtext" {
			return compiledPlan{}, semanticErr("field type cannot be grouped")
		}
		groupSet[name] = true
		usedKeys[name] = true
		col := "src." + pgx.Identifier{name}.Sanitize()
		groupExprs = append(groupExprs, col)
		sortExprs[name] = col
		projections = append(projections, formatColumnExpr(name, kind, gateway.MaskNone))
		columns = append(columns, &pb.QueryColumn{
			Key:   name,
			Label: fieldLabel(f, name),
			Type:  kind,
		})
	}
	for _, s := range plan.Select {
		if !groupSet[s] {
			return compiledPlan{}, semanticErr("select fields must appear in groupBy")
		}
	}

	for _, m := range plan.Metrics {
		if !validAlias(m.Alias) || usedKeys[m.Alias] {
			return compiledPlan{}, semanticErr("invalid or duplicate metric alias")
		}
		usedKeys[m.Alias] = true
		proj, rawExpr, colType, defaultLabel, err := compileMetric(m, readable)
		if err != nil {
			return compiledPlan{}, err
		}
		projections = append(projections, proj)
		sortExprs[m.Alias] = rawExpr
		label := strings.TrimSpace(m.Label)
		if label == "" || utf8.RuneCountInString(label) > 64 || strings.ContainsAny(label, "\r\n\x00") {
			label = defaultLabel
		}
		columns = append(columns, &pb.QueryColumn{
			Key:   m.Alias,
			Label: label,
			Type:  colType,
		})
	}

	orderParts := make([]string, 0, len(plan.Sort)+len(plan.GroupBy))
	sortSeen := make(map[string]bool, len(plan.Sort))
	for _, s := range plan.Sort {
		expr, ok := sortExprs[s.Field]
		if !ok {
			return compiledPlan{}, semanticErr("sort field must be in groupBy or metrics")
		}
		if sortSeen[s.Field] {
			return compiledPlan{}, semanticErr("duplicate sort field")
		}
		sortSeen[s.Field] = true
		dir, err := sortDir(s.Direction)
		if err != nil {
			return compiledPlan{}, err
		}
		orderParts = append(orderParts, expr+" "+dir)
	}
	for _, g := range plan.GroupBy {
		if !sortSeen[g] {
			orderParts = append(orderParts, sortExprs[g]+" ASC")
		}
	}

	var b strings.Builder
	b.WriteString("SELECT row_to_json(t.*) FROM (SELECT ")
	b.WriteString(strings.Join(projections, ", "))
	b.WriteString(" FROM ")
	b.WriteString(table)
	b.WriteString(" AS src ")
	b.WriteString(where)
	if len(groupExprs) > 0 {
		b.WriteString(" GROUP BY ")
		b.WriteString(strings.Join(groupExprs, ", "))
	}
	if len(orderParts) > 0 {
		b.WriteString(" ORDER BY ")
		b.WriteString(strings.Join(orderParts, ", "))
	}
	args = append(args, int64(limit+1))
	fmt.Fprintf(&b, " LIMIT $%d) AS t", len(args))
	return compiledPlan{sql: b.String(), args: args, columns: columns, limit: limit}, nil
}

func compileMetric(m MetricSpec, readable map[string]map[string]any) (proj, sortExpr, colType, defaultLabel string, err error) {
	alias := pgx.Identifier{m.Alias}.Sanitize()
	switch m.Op {
	case "count":
		if m.Field == "*" {
			return "COUNT(*) AS " + alias, "COUNT(*)", "integer", "数量", nil
		}
		f := readable[m.Field]
		if f == nil {
			return "", "", "", "", semanticErr("unknown or deprecated metric field")
		}
		raw := "COUNT(src." + pgx.Identifier{m.Field}.Sanitize() + ")"
		return raw + " AS " + alias, raw, "integer", fieldLabel(f, m.Field) + "计数", nil
	case "sum":
		f := readable[m.Field]
		if f == nil {
			return "", "", "", "", semanticErr("unknown or deprecated metric field")
		}
		kind, _ := f["type"].(string)
		raw := "SUM(src." + pgx.Identifier{m.Field}.Sanitize() + ")"
		switch kind {
		case "integer":
			return raw + " AS " + alias, raw, "integer", fieldLabel(f, m.Field) + "合计", nil
		case "decimal":
			return raw + "::text AS " + alias, raw, "decimal", fieldLabel(f, m.Field) + "合计", nil
		default:
			return "", "", "", "", semanticErr("sum requires numeric field")
		}
	case "avg":
		f := readable[m.Field]
		if f == nil {
			return "", "", "", "", semanticErr("unknown or deprecated metric field")
		}
		kind, _ := f["type"].(string)
		if kind != "integer" && kind != "decimal" {
			return "", "", "", "", semanticErr("avg requires numeric field")
		}
		raw := "AVG(src." + pgx.Identifier{m.Field}.Sanitize() + ")"
		return "trim_scale(round(" + raw + "::numeric, 6))::text AS " + alias, raw, "decimal", fieldLabel(f, m.Field) + "均值", nil
	case "min", "max":
		f := readable[m.Field]
		if f == nil {
			return "", "", "", "", semanticErr("unknown or deprecated metric field")
		}
		kind, _ := f["type"].(string)
		fn := strings.ToUpper(m.Op)
		suffix := "最小值"
		if m.Op == "max" {
			suffix = "最大值"
		}
		raw := fn + "(src." + pgx.Identifier{m.Field}.Sanitize() + ")"
		switch kind {
		case "integer":
			return raw + " AS " + alias, raw, "integer", fieldLabel(f, m.Field) + suffix, nil
		case "decimal":
			return raw + "::text AS " + alias, raw, "decimal", fieldLabel(f, m.Field) + suffix, nil
		case "date":
			return `to_char(` + raw + `, 'YYYY-MM-DD') AS ` + alias, raw, "date", fieldLabel(f, m.Field) + suffix, nil
		case "datetime":
			return `to_char(` + raw + `, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ` + alias, raw, "datetime", fieldLabel(f, m.Field) + suffix, nil
		default:
			return "", "", "", "", semanticErr("min/max requires numeric or date field")
		}
	default:
		return "", "", "", "", semanticErr("unsupported metric operator")
	}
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

func fieldLabel(f map[string]any, fallback string) string {
	if label, ok := f["label"].(string); ok && strings.TrimSpace(label) != "" {
		return label
	}
	return fallback
}

func validAlias(name string) bool {
	return aliasPattern.MatchString(name) && !strings.HasPrefix(name, "sys_") && !strings.HasPrefix(name, "pg_")
}

func sortDir(raw string) (string, error) {
	switch strings.ToLower(raw) {
	case "", "asc":
		return "ASC", nil
	case "desc":
		return "DESC", nil
	default:
		return "", semanticErr("invalid sort direction")
	}
}

func buildWhere(filters []FilterClause, readable map[string]map[string]any, args *[]any) (string, error) {
	conditions := []string{`src."deleted_at" IS NULL`}
	for _, flt := range filters {
		f := readable[flt.Field]
		if f == nil {
			return "", semanticErr("unknown or deprecated filter field")
		}
		expr, err := filterPredicate(flt.Field, flt.Operator, f, flt.Value, args)
		if err != nil {
			return "", err
		}
		conditions = append(conditions, expr)
	}
	return "WHERE " + strings.Join(conditions, " AND "), nil
}

func filterPredicate(name, op string, field map[string]any, raw json.RawMessage, args *[]any) (string, error) {
	kind, _ := field["type"].(string)
	if kind == "json" {
		return "", semanticErr("json field cannot be filtered")
	}
	col := "src." + pgx.Identifier{name}.Sanitize()
	bind := func(value json.RawMessage, checkEnum bool) (string, error) {
		param, arg, err := bindValue(field, value, len(*args)+1, checkEnum)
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
	case "is_null", "is_not_null":
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			return "", semanticErr("null check filter must not specify a value")
		}
		if op == "is_null" {
			return col + " IS NULL", nil
		}
		return col + " IS NOT NULL", nil
	case "eq", "neq":
		param, err := bind(raw, true)
		if err != nil {
			return "", err
		}
		if op == "neq" {
			return col + " <> " + param, nil
		}
		return col + " = " + param, nil
	case "gt", "gte", "lt", "lte":
		if kind != "integer" && kind != "decimal" && kind != "date" && kind != "datetime" {
			return "", semanticErr("comparison operator requires numeric or date field")
		}
		param, err := bind(raw, false)
		if err != nil {
			return "", err
		}
		symbol := map[string]string{"gt": " > ", "gte": " >= ", "lt": " < ", "lte": " <= "}[op]
		return col + symbol + param, nil
	case "ilike":
		if kind != "text" && kind != "longtext" && kind != "enum" {
			return "", semanticErr("ilike requires text or enum field")
		}
		param, err := bind(raw, false)
		if err != nil {
			return "", err
		}
		return col + " ILIKE " + param + " ESCAPE E'\\\\'", nil
	case "in":
		var values []json.RawMessage
		if json.Unmarshal(raw, &values) != nil || len(values) == 0 || len(values) > 100 {
			return "", semanticErr("in filter requires 1 to 100 values")
		}
		parts := make([]string, 0, len(values))
		for _, v := range values {
			param, err := bind(v, true)
			if err != nil {
				return "", err
			}
			parts = append(parts, param)
		}
		return col + " IN (" + strings.Join(parts, ", ") + ")", nil
	case "between", "gte_lte", "date_range":
		if kind != "integer" && kind != "decimal" && kind != "date" && kind != "datetime" {
			return "", semanticErr("range filter requires numeric or date field")
		}
		var values []json.RawMessage
		if json.Unmarshal(raw, &values) != nil || len(values) != 2 {
			return "", semanticErr("range filter requires two bounds")
		}
		var parts []string
		for i, v := range values {
			if bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
				continue
			}
			param, err := bind(v, false)
			if err != nil {
				return "", err
			}
			parts = append(parts, col+[]string{" >= ", " <= "}[i]+param)
		}
		if len(parts) == 0 {
			return "", semanticErr("range filter requires at least one bound")
		}
		return "(" + strings.Join(parts, " AND ") + ")", nil
	default:
		return "", semanticErr("unsupported filter operator")
	}
}

func bindValue(field map[string]any, raw json.RawMessage, position int, checkEnum bool) (string, string, error) {
	kind, _ := field["type"].(string)
	sqlType := ddl.SQLType(kind)
	raw = bytes.TrimSpace(raw)
	if position < 1 || sqlType == "" || len(raw) == 0 || !utf8.Valid(raw) || bytes.Equal(raw, []byte("null")) {
		return "", "", semanticErr("invalid filter value")
	}
	placeholder := "$" + strconv.Itoa(position) + "::text::" + sqlType
	var rules map[string]any
	if checkEnum && kind == "enum" {
		rules, _ = field["validation"].(map[string]any)
	}
	var value any
	var arg string
	switch kind {
	case "integer":
		var n int32
		if json.Unmarshal(raw, &n) != nil {
			return "", "", semanticErr("invalid integer filter value")
		}
		value, arg = float64(n), strconv.FormatInt(int64(n), 10)
	case "decimal":
		if raw[0] == '"' {
			if json.Unmarshal(raw, &arg) != nil || strings.IndexByte(arg, 0) >= 0 {
				return "", "", semanticErr("invalid decimal filter value")
			}
		} else {
			// Accept exact JSON numeric literals without routing through float64.
			arg = string(raw)
		}
		value = arg
	case "boolean":
		var b bool
		if json.Unmarshal(raw, &b) != nil {
			return "", "", semanticErr("invalid boolean filter value")
		}
		value, arg = b, strconv.FormatBool(b)
	default:
		if json.Unmarshal(raw, &arg) != nil || strings.IndexByte(arg, 0) >= 0 {
			return "", "", semanticErr("invalid filter value")
		}
		value = arg
	}
	if !registry.ValidValue(kind, value, rules) {
		return "", "", semanticErr("invalid filter value for field type")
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
