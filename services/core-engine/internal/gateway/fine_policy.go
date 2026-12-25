package gateway

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type MaskStrategy string

const (
	MaskNone  MaskStrategy = "none"
	MaskPhone MaskStrategy = "phone"
	MaskEmail MaskStrategy = "email"
	MaskFull  MaskStrategy = "full"
	MaskLast4 MaskStrategy = "last4"
)

func ValidMaskStrategy(s MaskStrategy) bool {
	switch s {
	case MaskNone, MaskPhone, MaskEmail, MaskFull, MaskLast4:
		return true
	}
	return false
}

// RoleGrant holds one role's raw grants alongside its ID so row policies can be
// combined accurately per granting role.
type RoleGrant struct {
	ID          string
	Code        string
	Permissions []string
}

type FieldPolicy struct {
	RoleID       string
	Resource     string
	FieldName    string
	CanRead      bool
	CanWrite     bool
	MaskStrategy MaskStrategy
}

type RowPolicy struct {
	RoleID    string
	Resource  string
	FieldName string
	Operator  string // eq | neq | in
	Values    []any
}

// PluginDataScope is the authoritative field/mask/row policy bundle passed to
// M4-3 backend plugins so plugins obey the exact same rules as CRUD, ChatBI, and Export.
type PluginDataScope struct {
	Resource      string
	Operation     string
	AllowedFields map[string]bool
	FieldMasks    map[string]MaskStrategy
	RowWhereSQL   string
	RowWhereArgs  []any
}

// AllowsFieldNamed combines table/permissionKey RBAC with fine-grained sys_field_policies.
// Masked fields can be read or exported in masked form, but cannot be filtered, sorted,
// or grouped (preventing value-recovery oracle attacks).
func (p Principal) AllowsFieldNamed(resource, fieldName, operation, permissionKey string) bool {
	if !p.AllowsField(resource, operation, permissionKey) {
		return false
	}
	policies := p.fieldPoliciesFor(resource, fieldName)
	if len(policies) == 0 {
		return true
	}
	switch operation {
	case "create", "update":
		for _, fp := range policies {
			if fp.CanWrite {
				return true
			}
		}
		return false
	case "filter", "sort", "aggregate":
		// Require an unmasked readable grant to prevent masking oracle leakage.
		for _, fp := range policies {
			if fp.CanRead && fp.MaskStrategy == MaskNone {
				return true
			}
		}
		return false
	case "read", "export":
		for _, fp := range policies {
			if fp.CanRead {
				return true
			}
		}
		return false
	default:
		return false
	}
}

// FieldMask returns the effective masking strategy for (resource, fieldName).
// If any attached role explicitly permits unmasked reading, MaskNone is returned.
func (p Principal) FieldMask(resource, fieldName string) MaskStrategy {
	policies := p.fieldPoliciesFor(resource, fieldName)
	if len(policies) == 0 {
		return MaskNone
	}
	chosen := MaskNone
	for _, fp := range policies {
		if !fp.CanRead {
			continue
		}
		if fp.MaskStrategy == MaskNone {
			return MaskNone
		}
		if chosen == MaskNone {
			chosen = fp.MaskStrategy
		}
	}
	return chosen
}

func (p Principal) fieldPoliciesFor(resource, fieldName string) []FieldPolicy {
	var out []FieldPolicy
	for _, fp := range p.FieldPolicies {
		if fp.Resource == resource && fp.FieldName == fieldName {
			out = append(out, fp)
		}
	}
	return out
}

// MaskColumnSQL wraps an already-sanitized SQL column expression with deterministic masking.
// Unmasked values never leave PostgreSQL when strategy != MaskNone.
func MaskColumnSQL(expr string, strategy MaskStrategy) string {
	switch strategy {
	case MaskNone, "":
		return expr
	case MaskFull:
		return fmt.Sprintf("CASE WHEN %s IS NULL THEN NULL ELSE '****' END", expr)
	case MaskPhone:
		return fmt.Sprintf(
			"CASE WHEN %s IS NULL THEN NULL WHEN length((%s)::text) >= 7 THEN left((%s)::text, 3) || '****' || right((%s)::text, 4) ELSE '****' END",
			expr, expr, expr, expr,
		)
	case MaskEmail:
		return fmt.Sprintf(
			"CASE WHEN %s IS NULL THEN NULL WHEN position('@' IN (%s)::text) > 1 THEN left((%s)::text, 1) || '***' || substring((%s)::text FROM position('@' IN (%s)::text)) ELSE '****' END",
			expr, expr, expr, expr, expr,
		)
	case MaskLast4:
		return fmt.Sprintf(
			"CASE WHEN %s IS NULL THEN NULL WHEN length((%s)::text) > 4 THEN '****' || right((%s)::text, 4) ELSE '****' END",
			expr, expr, expr,
		)
	default:
		return fmt.Sprintf("CASE WHEN %s IS NULL THEN NULL ELSE '****' END", expr)
	}
}

func (p Principal) roleGrantsOperation(role RoleGrant, resource, operation string) bool {
	verb := operation
	switch operation {
	case "filter", "sort", "aggregate":
		verb = "read"
	}
	exact := "app:" + resource + ":" + verb
	wild := "app:*:" + verb
	return slices.Contains(role.Permissions, exact) || slices.Contains(role.Permissions, wild)
}

func (p Principal) resolvePolicyValue(raw any) any {
	if s, ok := raw.(string); ok {
		switch s {
		case "$current_user_id":
			return p.UserID
		case "$current_workspace_id":
			return p.WorkspaceID
		}
	}
	return raw
}

func (p Principal) roleGrantsAnyOnResource(role RoleGrant, resource string) bool {
	prefix := "app:" + resource + ":"
	for _, perm := range role.Permissions {
		if strings.HasPrefix(perm, prefix) || strings.HasPrefix(perm, "app:*:") {
			return true
		}
	}
	return false
}

// groupedRowPolicies partitions row policies into:
// - grantingGroups: one slice per role that grants the resource operation (empty slice means unrestricted)
// - restrictionGroups: one slice per restriction-only role (grants no app permissions on resource) that attaches row policies
func (p Principal) groupedRowPolicies(resource, operation string) (hasAny bool, unrestricted bool, grantingGroups [][]RowPolicy, restrictionGroups [][]RowPolicy) {
	byRole := make(map[string][]RowPolicy)
	for _, rp := range p.RowPolicies {
		if rp.Resource == resource {
			byRole[rp.RoleID] = append(byRole[rp.RoleID], rp)
			hasAny = true
		}
	}
	if !hasAny {
		return false, true, nil, nil
	}
	if len(p.RoleGrants) == 0 {
		// Fallback for unit-constructed Principals without RoleGrants populated:
		// group policies by RoleID and union across roles.
		for _, group := range byRole {
			grantingGroups = append(grantingGroups, group)
		}
		return true, false, grantingGroups, nil
	}
	for _, role := range p.RoleGrants {
		group := byRole[role.ID]
		if p.roleGrantsOperation(role, resource, operation) {
			if len(group) == 0 {
				unrestricted = true
			} else {
				grantingGroups = append(grantingGroups, group)
			}
		} else if len(group) > 0 && !p.roleGrantsAnyOnResource(role, resource) {
			restrictionGroups = append(restrictionGroups, group)
		}
	}
	return true, unrestricted, grantingGroups, restrictionGroups
}

// RowFilterSQL compiles a strictly parameterized SQL predicate for the caller's row policies.
// Returns ("", nil, nil) when no row restriction applies.
// Fails closed if any active row policy references an unknown or deprecated field.
func (p Principal) RowFilterSQL(resource, operation, alias string, activeFields map[string]map[string]any, argOffset int) (string, []any, error) {
	hasAny, unrestricted, grantingGroups, restrictionGroups := p.groupedRowPolicies(resource, operation)
	if !hasAny {
		return "", nil, nil
	}
	var args []any
	nextParam := func(val any) string {
		args = append(args, val)
		return fmt.Sprintf("$%d", argOffset+len(args))
	}
	compileClause := func(rp RowPolicy) (string, error) {
		field, ok := activeFields[rp.FieldName]
		if !ok || field["deprecatedAt"] != nil {
			return "", status.Error(codes.PermissionDenied, "row policy references unavailable field")
		}
		col := pgx.Identifier{rp.FieldName}.Sanitize()
		if alias != "" {
			col = alias + "." + col
		}
		vals := make([]any, 0, len(rp.Values))
		for _, v := range rp.Values {
			vals = append(vals, p.resolvePolicyValue(v))
		}
		if len(vals) == 0 {
			return "", status.Error(codes.PermissionDenied, "empty row policy values")
		}
		switch rp.Operator {
		case "eq":
			if len(vals) != 1 {
				return "", status.Error(codes.PermissionDenied, "invalid eq row policy")
			}
			return col + " = " + nextParam(vals[0]), nil
		case "neq":
			if len(vals) != 1 {
				return "", status.Error(codes.PermissionDenied, "invalid neq row policy")
			}
			return fmt.Sprintf("(%s IS NULL OR %s <> %s)", col, col, nextParam(vals[0])), nil
		case "in":
			placeholders := make([]string, len(vals))
			for i, v := range vals {
				placeholders[i] = nextParam(v)
			}
			return fmt.Sprintf("%s IN (%s)", col, strings.Join(placeholders, ", ")), nil
		default:
			return "", status.Error(codes.PermissionDenied, "unsupported row policy operator")
		}
	}
	compileGroup := func(group []RowPolicy) (string, error) {
		parts := make([]string, 0, len(group))
		for _, rp := range group {
			clause, err := compileClause(rp)
			if err != nil {
				return "", err
			}
			parts = append(parts, clause)
		}
		return "(" + strings.Join(parts, " AND ") + ")", nil
	}

	var top []string
	if len(grantingGroups) > 0 {
		orParts := make([]string, 0, len(grantingGroups))
		for _, g := range grantingGroups {
			clause, err := compileGroup(g)
			if err != nil {
				return "", nil, err
			}
			orParts = append(orParts, clause)
		}
		if unrestricted {
			args = nil
		} else {
			top = append(top, "("+strings.Join(orParts, " OR ")+")")
		}
	}
	for _, g := range restrictionGroups {
		clause, err := compileGroup(g)
		if err != nil {
			return "", nil, err
		}
		top = append(top, clause)
	}
	if len(top) == 0 {
		return "", nil, nil
	}
	return "(" + strings.Join(top, " AND ") + ")", args, nil
}

// RowMatchesRecord evaluates the caller's row policies against an in-memory record map
// (used by CreateRecord/UpdateRecord to prevent inserting or moving rows outside scope).
func (p Principal) RowMatchesRecord(resource, operation string, activeFields map[string]map[string]any, record map[string]any) (bool, error) {
	hasAny, unrestricted, grantingGroups, restrictionGroups := p.groupedRowPolicies(resource, operation)
	if !hasAny {
		return true, nil
	}
	matchClause := func(rp RowPolicy) (bool, error) {
		field, ok := activeFields[rp.FieldName]
		if !ok || field["deprecatedAt"] != nil {
			return false, status.Error(codes.PermissionDenied, "row policy references unavailable field")
		}
		actual, exists := record[rp.FieldName]
		if !exists {
			actual = field["defaultValue"]
		}
		vals := make([]any, 0, len(rp.Values))
		for _, v := range rp.Values {
			vals = append(vals, p.resolvePolicyValue(v))
		}
		switch rp.Operator {
		case "eq":
			if len(vals) != 1 {
				return false, status.Error(codes.PermissionDenied, "invalid eq row policy")
			}
			return policyEqual(actual, vals[0]), nil
		case "neq":
			if len(vals) != 1 {
				return false, status.Error(codes.PermissionDenied, "invalid neq row policy")
			}
			return !policyEqual(actual, vals[0]), nil
		case "in":
			for _, v := range vals {
				if policyEqual(actual, v) {
					return true, nil
				}
			}
			return false, nil
		default:
			return false, status.Error(codes.PermissionDenied, "unsupported row policy operator")
		}
	}
	matchGroup := func(group []RowPolicy) (bool, error) {
		for _, rp := range group {
			ok, err := matchClause(rp)
			if err != nil || !ok {
				return false, err
			}
		}
		return true, nil
	}
	if len(grantingGroups) > 0 {
		matchedAny := false
		for _, g := range grantingGroups {
			ok, err := matchGroup(g)
			if err != nil {
				return false, err
			}
			if ok {
				matchedAny = true
			}
		}
		if !unrestricted && !matchedAny {
			return false, nil
		}
	}
	for _, g := range restrictionGroups {
		ok, err := matchGroup(g)
		if err != nil || !ok {
			return false, err
		}
	}
	return true, nil
}

func policyEqual(actual, expected any) bool {
	if actual == nil || expected == nil {
		return actual == expected
	}
	return normalizeScalar(actual) == normalizeScalar(expected)
}

func normalizeScalar(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case int:
		return strconv.Itoa(x)
	case int32:
		return strconv.FormatInt(int64(x), 10)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case json.Number:
		return x.String()
	default:
		return fmt.Sprint(x)
	}
}

// RoleRowGroup pairs a role's code with its active row policies for a resource.
type RoleRowGroup struct {
	RoleID   string
	RoleCode string
	Policies []RowPolicy
}

// RowScopeAnalysis captures the exact runtime row-policy merge grouping for inspection/preview.
type RowScopeAnalysis struct {
	HasAny              bool
	Unrestricted        bool
	UnrestrictedByRoles []string
	GrantingGroups      []RoleRowGroup
	RestrictionGroups   []RoleRowGroup
}

// ResolvePolicyValue resolves dynamic policy placeholders ($current_user_id, $current_workspace_id)
// using the exact same rules as runtime SQL compilation.
func (p Principal) ResolvePolicyValue(raw any) any {
	return p.resolvePolicyValue(raw)
}

// AnalyzeRowScope mirrors groupedRowPolicies with role codes attached so M5-10 effective
// permission preview stays 100% consistent with runtime CRUD/ChatBI/Export/Plugin execution.
func (p Principal) AnalyzeRowScope(resource, operation string) RowScopeAnalysis {
	byRole := make(map[string][]RowPolicy)
	hasAny := false
	for _, rp := range p.RowPolicies {
		if rp.Resource == resource {
			byRole[rp.RoleID] = append(byRole[rp.RoleID], rp)
			hasAny = true
		}
	}
	res := RowScopeAnalysis{HasAny: hasAny}
	for _, role := range p.RoleGrants {
		group := byRole[role.ID]
		if p.roleGrantsOperation(role, resource, operation) {
			if len(group) == 0 {
				res.Unrestricted = true
				res.UnrestrictedByRoles = append(res.UnrestrictedByRoles, role.Code)
			} else {
				res.GrantingGroups = append(res.GrantingGroups, RoleRowGroup{
					RoleID: role.ID, RoleCode: role.Code, Policies: group,
				})
			}
		} else if len(group) > 0 && !p.roleGrantsAnyOnResource(role, resource) {
			res.RestrictionGroups = append(res.RestrictionGroups, RoleRowGroup{
				RoleID: role.ID, RoleCode: role.Code, Policies: group,
			})
		}
	}
	if !hasAny {
		res.Unrestricted = true
	}
	return res
}

// AuthorizePluginData computes the authoritative field permissions, masking strategies,
// and parameterized row filter SQL for a backend plugin action invoked on behalf of p.
func (p Principal) AuthorizePluginData(resource, operation string, activeFields map[string]map[string]any, alias string, argOffset int) (PluginDataScope, error) {
	if !p.Allows("app:" + resource + ":" + operation) {
		return PluginDataScope{}, denied
	}
	where, args, err := p.RowFilterSQL(resource, operation, alias, activeFields, argOffset)
	if err != nil {
		return PluginDataScope{}, err
	}
	scope := PluginDataScope{
		Resource:      resource,
		Operation:     operation,
		AllowedFields: make(map[string]bool, len(activeFields)),
		FieldMasks:    make(map[string]MaskStrategy, len(activeFields)),
		RowWhereSQL:   where,
		RowWhereArgs:  args,
	}
	for name, f := range activeFields {
		if f["deprecatedAt"] != nil {
			continue
		}
		key, _ := f["permissionKey"].(string)
		if p.AllowsFieldNamed(resource, name, operation, key) {
			scope.AllowedFields[name] = true
			if operation == "read" || operation == "export" {
				scope.FieldMasks[name] = p.FieldMask(resource, name)
			}
		}
	}
	return scope, nil
}
