package adminsvc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var (
	supportedPolicyOperators = []string{"eq", "neq", "in"}
	supportedMaskStrategies  = []string{
		string(gateway.MaskNone),
		string(gateway.MaskPhone),
		string(gateway.MaskEmail),
		string(gateway.MaskLast4),
		string(gateway.MaskFull),
	}
	supportedPolicyVariables = []string{"$current_user_id", "$current_workspace_id"}
)

type publishedFieldInfo struct {
	Meta       *pb.ResourceFieldMeta
	EnumValues map[string]bool
}

func parsePublishedSchemaFields(dataSchema map[string]any) ([]*pb.ResourceFieldMeta, map[string]publishedFieldInfo) {
	rawFields, _ := dataSchema["fields"].([]any)
	metas := make([]*pb.ResourceFieldMeta, 0, len(rawFields))
	byName := make(map[string]publishedFieldInfo, len(rawFields))
	for _, item := range rawFields {
		f, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name, _ := f["name"].(string)
		if name == "" {
			continue
		}
		label, _ := f["label"].(string)
		if label == "" {
			label = name
		}
		ftype, _ := f["type"].(string)
		permKey, _ := f["permissionKey"].(string)
		sysManaged, _ := f["systemManaged"].(bool)
		deprecated := f["deprecatedAt"] != nil

		var enumList []string
		enumSet := make(map[string]bool)
		if valObj, ok := f["validation"].(map[string]any); ok {
			if opts, ok := valObj["enumOptions"].([]any); ok {
				for _, optRaw := range opts {
					opt, ok := optRaw.(map[string]any)
					if !ok {
						continue
					}
					if v, ok := opt["value"].(string); ok && v != "" {
						enumList = append(enumList, v)
						enumSet[v] = true
					}
				}
			}
		}

		meta := &pb.ResourceFieldMeta{
			Name:          name,
			Label:         label,
			Type:          ftype,
			PermissionKey: permKey,
			SystemManaged: sysManaged,
			Deprecated:    deprecated,
			EnumValues:    enumList,
		}
		metas = append(metas, meta)
		byName[name] = publishedFieldInfo{Meta: meta, EnumValues: enumSet}
	}
	return metas, byName
}

func loadRolePoliciesTx(ctx context.Context, tx pgx.Tx, workspaceID, roleID, resource string) ([]*pb.RoleFieldPolicy, []*pb.RoleRowPolicy, error) {
	var frows pgx.Rows
	var err error
	if resource != "" {
		frows, err = tx.Query(ctx, `
			SELECT resource, field_name, can_read, can_write, mask_strategy
			FROM forma_sys.sys_field_policies
			WHERE workspace_id = $1 AND role_id = $2::uuid AND resource = $3
			ORDER BY resource, field_name`,
			workspaceID, roleID, resource,
		)
	} else {
		frows, err = tx.Query(ctx, `
			SELECT resource, field_name, can_read, can_write, mask_strategy
			FROM forma_sys.sys_field_policies
			WHERE workspace_id = $1 AND role_id = $2::uuid
			ORDER BY resource, field_name`,
			workspaceID, roleID,
		)
	}
	if err != nil {
		return nil, nil, err
	}
	defer frows.Close()
	var fieldPolicies []*pb.RoleFieldPolicy
	for frows.Next() {
		var fp pb.RoleFieldPolicy
		if err := frows.Scan(&fp.Resource, &fp.FieldName, &fp.CanRead, &fp.CanWrite, &fp.MaskStrategy); err != nil {
			return nil, nil, err
		}
		fieldPolicies = append(fieldPolicies, &fp)
	}
	if err := frows.Err(); err != nil {
		return nil, nil, err
	}

	var rrows pgx.Rows
	if resource != "" {
		rrows, err = tx.Query(ctx, `
			SELECT resource, field_name, operator, values_json::text
			FROM forma_sys.sys_row_policies
			WHERE workspace_id = $1 AND role_id = $2::uuid AND resource = $3
			ORDER BY resource, field_name, id`,
			workspaceID, roleID, resource,
		)
	} else {
		rrows, err = tx.Query(ctx, `
			SELECT resource, field_name, operator, values_json::text
			FROM forma_sys.sys_row_policies
			WHERE workspace_id = $1 AND role_id = $2::uuid
			ORDER BY resource, field_name, id`,
			workspaceID, roleID,
		)
	}
	if err != nil {
		return nil, nil, err
	}
	defer rrows.Close()
	var rowPolicies []*pb.RoleRowPolicy
	for rrows.Next() {
		var rp pb.RoleRowPolicy
		if err := rrows.Scan(&rp.Resource, &rp.FieldName, &rp.Operator, &rp.ValuesJson); err != nil {
			return nil, nil, err
		}
		rowPolicies = append(rowPolicies, &rp)
	}
	if err := rrows.Err(); err != nil {
		return nil, nil, err
	}
	return fieldPolicies, rowPolicies, nil
}

func (s *Server) GetRolePolicies(ctx context.Context, r *pb.GetRolePoliciesRequest) (*pb.GetRolePoliciesResponse, error) {
	if !uuidPattern.MatchString(r.RoleId) {
		return nil, errInvalid
	}
	if r.Resource != "" && !gateway.ValidResource(r.Resource) {
		return nil, errInvalid
	}
	resp := &pb.GetRolePoliciesResponse{
		SupportedOperators:      slices.Clone(supportedPolicyOperators),
		SupportedMaskStrategies: slices.Clone(supportedMaskStrategies),
		SupportedVariables:      slices.Clone(supportedPolicyVariables),
	}
	err := s.run(ctx, r, false, func(tx pgx.Tx, p gateway.Principal) error {
		role, err := loadAdminRoleTx(ctx, tx, p.WorkspaceID, r.RoleId)
		if err != nil {
			return err
		}
		resp.Role = role

		var srows pgx.Rows
		if r.Resource != "" {
			srows, err = tx.Query(ctx, `
				SELECT resource, display_name, current_revision, data_schema
				FROM forma_sys.sys_schemas
				WHERE workspace_id = $1 AND resource = $2
				ORDER BY resource`, p.WorkspaceID, r.Resource)
		} else {
			srows, err = tx.Query(ctx, `
				SELECT resource, display_name, current_revision, data_schema
				FROM forma_sys.sys_schemas
				WHERE workspace_id = $1
				ORDER BY resource`, p.WorkspaceID)
		}
		if err != nil {
			return err
		}
		defer srows.Close()
		for srows.Next() {
			var res, display string
			var rev int32
			var dataSchema map[string]any
			if err := srows.Scan(&res, &display, &rev, &dataSchema); err != nil {
				return err
			}
			fields, _ := parsePublishedSchemaFields(dataSchema)
			resp.Resources = append(resp.Resources, &pb.PolicyResourceCatalog{
				Resource:    res,
				DisplayName: display,
				Revision:    rev,
				Fields:      fields,
			})
		}
		if err := srows.Err(); err != nil {
			return err
		}

		fps, rps, err := loadRolePoliciesTx(ctx, tx, p.WorkspaceID, r.RoleId, r.Resource)
		if err != nil {
			return err
		}
		resp.FieldPolicies = fps
		resp.RowPolicies = rps
		return nil
	})
	return resp, err
}

func validateRowPolicyValues(field publishedFieldInfo, operator, rawJSON string) (string, error) {
	if !slices.Contains(supportedPolicyOperators, operator) {
		return "", status.Errorf(codes.InvalidArgument, "unsupported row policy operator: %s", operator)
	}
	dec := json.NewDecoder(bytes.NewReader([]byte(rawJSON)))
	dec.UseNumber()
	var vals []any
	if err := dec.Decode(&vals); err != nil {
		return "", status.Error(codes.InvalidArgument, "row policy values must be a valid JSON array")
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return "", status.Error(codes.InvalidArgument, "row policy values must be a single JSON array")
	}
	if len(vals) == 0 || len(vals) > 50 {
		return "", status.Error(codes.InvalidArgument, "row policy must contain 1 to 50 values")
	}
	if (operator == "eq" || operator == "neq") && len(vals) != 1 {
		return "", status.Errorf(codes.InvalidArgument, "operator %s requires exactly one value", operator)
	}

	canonical := make([]any, 0, len(vals))
	for _, raw := range vals {
		switch v := raw.(type) {
		case string:
			if v == "" || len([]rune(v)) > 200 || hasControlChars(v) {
				return "", status.Error(codes.InvalidArgument, "invalid string row policy value")
			}
			if strings.HasPrefix(v, "$") {
				if !slices.Contains(supportedPolicyVariables, v) {
					return "", status.Errorf(codes.InvalidArgument, "unsupported dynamic variable %q", v)
				}
				if field.Meta.Type != "text" && field.Meta.Type != "longtext" {
					return "", status.Errorf(codes.InvalidArgument, "dynamic variable %q requires a text field", v)
				}
				canonical = append(canonical, v)
				continue
			}
			switch field.Meta.Type {
			case "text", "longtext", "date", "datetime":
				canonical = append(canonical, v)
			case "enum":
				if len(field.EnumValues) > 0 && !field.EnumValues[v] {
					return "", status.Errorf(codes.InvalidArgument, "invalid enum value %q for field %s", v, field.Meta.Name)
				}
				canonical = append(canonical, v)
			default:
				return "", status.Errorf(codes.InvalidArgument, "field %s (%s) does not accept string values", field.Meta.Name, field.Meta.Type)
			}
		case json.Number:
			switch field.Meta.Type {
			case "integer":
				n, err := strconv.ParseInt(v.String(), 10, 64)
				if err != nil {
					return "", status.Errorf(codes.InvalidArgument, "field %s requires an integer value", field.Meta.Name)
				}
				canonical = append(canonical, n)
			case "decimal":
				f, err := strconv.ParseFloat(v.String(), 64)
				if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
					return "", status.Errorf(codes.InvalidArgument, "field %s requires a finite number", field.Meta.Name)
				}
				canonical = append(canonical, f)
			default:
				return "", status.Errorf(codes.InvalidArgument, "field %s (%s) does not accept numeric values", field.Meta.Name, field.Meta.Type)
			}
		case bool:
			if field.Meta.Type != "boolean" {
				return "", status.Errorf(codes.InvalidArgument, "field %s (%s) does not accept boolean values", field.Meta.Name, field.Meta.Type)
			}
			canonical = append(canonical, v)
		default:
			return "", status.Error(codes.InvalidArgument, "row policy values must be primitive strings, numbers, or booleans")
		}
	}
	encoded, err := json.Marshal(canonical)
	if err != nil {
		return "", errInvalid
	}
	return string(encoded), nil
}

func callerMayManageResourcePolicies(actor gateway.Principal, resource string, fields []*pb.RoleFieldPolicy, beforeFields []*pb.RoleFieldPolicy) error {
	if isSuperAdmin(actor) {
		return nil
	}
	// A non-super-admin who is themselves row-scoped on this resource cannot rewrite row/field policies on it.
	for _, rp := range actor.RowPolicies {
		if rp.Resource == resource {
			return errDenied
		}
	}
	// If the caller themselves has restrictive field policies on this resource, prevent loosening them on another role.
	restricted := make(map[string]gateway.FieldPolicy)
	for _, fp := range actor.FieldPolicies {
		if fp.Resource == resource && (!fp.CanRead || !fp.CanWrite || fp.MaskStrategy != gateway.MaskNone) {
			restricted[fp.FieldName] = fp
		}
	}
	if len(restricted) == 0 {
		return nil
	}
	nextByField := make(map[string]*pb.RoleFieldPolicy, len(fields))
	for _, fp := range fields {
		nextByField[fp.FieldName] = fp
	}
	for fieldName, actorFP := range restricted {
		next, hasExplicit := nextByField[fieldName]
		if !hasExplicit {
			// Removing an explicit restriction falls back to default readable/writable/unmasked.
			for _, prev := range beforeFields {
				if prev.FieldName == fieldName {
					return errDenied
				}
			}
			continue
		}
		if !actorFP.CanRead && next.CanRead {
			return errDenied
		}
		if !actorFP.CanWrite && next.CanWrite {
			return errDenied
		}
		if actorFP.MaskStrategy != gateway.MaskNone && next.MaskStrategy == string(gateway.MaskNone) && next.CanRead {
			return errDenied
		}
	}
	return nil
}

func fieldPoliciesEqual(a, b []*pb.RoleFieldPolicy) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Resource != b[i].Resource ||
			a[i].FieldName != b[i].FieldName ||
			a[i].CanRead != b[i].CanRead ||
			a[i].CanWrite != b[i].CanWrite ||
			a[i].MaskStrategy != b[i].MaskStrategy {
			return false
		}
	}
	return true
}

func rowPoliciesEqual(a, b []*pb.RoleRowPolicy) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Resource != b[i].Resource ||
			a[i].FieldName != b[i].FieldName ||
			a[i].Operator != b[i].Operator ||
			a[i].ValuesJson != b[i].ValuesJson {
			return false
		}
	}
	return true
}

func auditFieldPolicies(items []*pb.RoleFieldPolicy) []map[string]any {
	out := make([]map[string]any, 0, len(items))
	for _, fp := range items {
		out = append(out, map[string]any{
			"fieldName":    fp.FieldName,
			"canRead":      fp.CanRead,
			"canWrite":     fp.CanWrite,
			"maskStrategy": fp.MaskStrategy,
		})
	}
	return out
}

func auditRowPolicies(items []*pb.RoleRowPolicy) []map[string]any {
	out := make([]map[string]any, 0, len(items))
	for _, rp := range items {
		out = append(out, map[string]any{
			"fieldName":  rp.FieldName,
			"operator":   rp.Operator,
			"valuesJson": rp.ValuesJson,
		})
	}
	return out
}

// ReplaceRolePolicies atomically replaces field and row policies for one published resource on a role.
// Strictly accepts structured fields, allowed operators (eq/neq/in), and approved variables only — never raw SQL.
func (s *Server) ReplaceRolePolicies(ctx context.Context, r *pb.ReplaceRolePoliciesRequest) (*pb.ReplaceRolePoliciesResponse, error) {
	if !uuidPattern.MatchString(r.RoleId) || !gateway.ValidResource(r.Resource) || r.ExpectedVersion < 1 ||
		len(r.FieldPolicies) > 100 || len(r.RowPolicies) > 50 {
		return nil, errInvalid
	}

	resp := new(pb.ReplaceRolePoliciesResponse)
	err := s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_policies", r.RoleId)

		var code string
		var isReserved, isProtected bool
		var currentVersion int32
		if err := tx.QueryRow(ctx, `
			SELECT code, is_reserved, is_protected, version
			FROM forma_sys.sys_roles
			WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`,
			p.WorkspaceID, r.RoleId,
		).Scan(&code, &isReserved, &isProtected, &currentVersion); err != nil {
			return err
		}
		if isReserved || gateway.IsReservedRole(code) {
			return errDenied
		}
		touchesSelf, touchesProtected, err := roleTouchesProtectedOrSelfTx(ctx, tx, p.WorkspaceID, r.RoleId, p.UserID)
		if err != nil {
			return err
		}
		if touchesSelf {
			return errDenied
		}
		if !isSuperAdmin(p) && (isProtected || touchesProtected) {
			return errDenied
		}
		if currentVersion != r.ExpectedVersion {
			return errConflict
		}

		var dataSchema map[string]any
		if err := tx.QueryRow(ctx, `
			SELECT data_schema
			FROM forma_sys.sys_schemas
			WHERE workspace_id = $1 AND resource = $2 FOR SHARE`,
			p.WorkspaceID, r.Resource,
		).Scan(&dataSchema); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return status.Error(codes.InvalidArgument, "unknown published resource")
			}
			return err
		}
		_, fieldMap := parsePublishedSchemaFields(dataSchema)

		// Validate & normalize field policies.
		seenFields := make(map[string]bool, len(r.FieldPolicies))
		normalizedFields := make([]*pb.RoleFieldPolicy, 0, len(r.FieldPolicies))
		for _, fp := range r.FieldPolicies {
			if fp == nil || (fp.Resource != "" && fp.Resource != r.Resource) {
				return errInvalid
			}
			info, ok := fieldMap[fp.FieldName]
			if !ok || info.Meta.Deprecated {
				return status.Errorf(codes.InvalidArgument, "field %q is not an active field on %s", fp.FieldName, r.Resource)
			}
			if seenFields[fp.FieldName] {
				return status.Errorf(codes.InvalidArgument, "duplicate field policy for %q", fp.FieldName)
			}
			seenFields[fp.FieldName] = true
			if !gateway.ValidMaskStrategy(gateway.MaskStrategy(fp.MaskStrategy)) {
				return status.Errorf(codes.InvalidArgument, "invalid mask strategy %q", fp.MaskStrategy)
			}
			if info.Meta.SystemManaged && fp.CanWrite {
				return status.Errorf(codes.InvalidArgument, "system-managed field %q cannot be writable", fp.FieldName)
			}
			normalizedFields = append(normalizedFields, &pb.RoleFieldPolicy{
				Resource:     r.Resource,
				FieldName:    fp.FieldName,
				CanRead:      fp.CanRead,
				CanWrite:     fp.CanWrite,
				MaskStrategy: fp.MaskStrategy,
			})
		}
		slices.SortFunc(normalizedFields, func(a, b *pb.RoleFieldPolicy) int {
			return strings.Compare(a.FieldName, b.FieldName)
		})

		// Validate & normalize row policies (zero arbitrary SQL).
		normalizedRows := make([]*pb.RoleRowPolicy, 0, len(r.RowPolicies))
		for _, rp := range r.RowPolicies {
			if rp == nil || (rp.Resource != "" && rp.Resource != r.Resource) {
				return errInvalid
			}
			info, ok := fieldMap[rp.FieldName]
			if !ok || info.Meta.Deprecated {
				return status.Errorf(codes.InvalidArgument, "row policy field %q is not an active field on %s", rp.FieldName, r.Resource)
			}
			if info.Meta.Type == "json" {
				return status.Errorf(codes.InvalidArgument, "json field %q is not supported in row policies", rp.FieldName)
			}
			canonicalValues, err := validateRowPolicyValues(info, rp.Operator, rp.ValuesJson)
			if err != nil {
				return err
			}
			normalizedRows = append(normalizedRows, &pb.RoleRowPolicy{
				Resource:   r.Resource,
				FieldName:  rp.FieldName,
				Operator:   rp.Operator,
				ValuesJson: canonicalValues,
			})
		}
		slices.SortFunc(normalizedRows, func(a, b *pb.RoleRowPolicy) int {
			if c := strings.Compare(a.FieldName, b.FieldName); c != 0 {
				return c
			}
			if c := strings.Compare(a.Operator, b.Operator); c != 0 {
				return c
			}
			return strings.Compare(a.ValuesJson, b.ValuesJson)
		})

		beforeFields, beforeRows, err := loadRolePoliciesTx(ctx, tx, p.WorkspaceID, r.RoleId, r.Resource)
		if err != nil {
			return err
		}
		if err := callerMayManageResourcePolicies(p, r.Resource, normalizedFields, beforeFields); err != nil {
			return err
		}

		// Replace field policies atomically for this (role, resource).
		if _, err := tx.Exec(ctx, `
			DELETE FROM forma_sys.sys_field_policies
			WHERE workspace_id = $1 AND role_id = $2::uuid AND resource = $3`,
			p.WorkspaceID, r.RoleId, r.Resource,
		); err != nil {
			return err
		}
		for _, fp := range normalizedFields {
			if _, err := tx.Exec(ctx, `
				INSERT INTO forma_sys.sys_field_policies
				    (workspace_id, role_id, resource, field_name, can_read, can_write, mask_strategy, updated_at)
				VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, now())`,
				p.WorkspaceID, r.RoleId, r.Resource, fp.FieldName, fp.CanRead, fp.CanWrite, fp.MaskStrategy,
			); err != nil {
				return err
			}
		}

		// Replace row policies atomically for this (role, resource).
		if _, err := tx.Exec(ctx, `
			DELETE FROM forma_sys.sys_row_policies
			WHERE workspace_id = $1 AND role_id = $2::uuid AND resource = $3`,
			p.WorkspaceID, r.RoleId, r.Resource,
		); err != nil {
			return err
		}
		for _, rp := range normalizedRows {
			if _, err := tx.Exec(ctx, `
				INSERT INTO forma_sys.sys_row_policies
				    (workspace_id, role_id, resource, field_name, operator, values_json, updated_at)
				VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, now())`,
				p.WorkspaceID, r.RoleId, r.Resource, rp.FieldName, rp.Operator, rp.ValuesJson,
			); err != nil {
				return err
			}
		}

		// Bump role optimistic-lock version.
		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_roles
			SET version = version + 1, updated_at = now()
			WHERE workspace_id = $1 AND id = $2::uuid`,
			p.WorkspaceID, r.RoleId,
		); err != nil {
			return err
		}

		// Whenever field or row policies changed, bump members' auth_version so old sessions and delegations immediately invalidate.
		changed := !fieldPoliciesEqual(beforeFields, normalizedFields) || !rowPoliciesEqual(beforeRows, normalizedRows)
		if changed {
			if _, err := tx.Exec(ctx, `
				UPDATE forma_sys.sys_users u
				SET auth_version = u.auth_version + 1, updated_at = now()
				FROM forma_sys.sys_user_roles ur
				WHERE ur.workspace_id = $1 AND ur.role_id = $2::uuid
				  AND u.workspace_id = ur.workspace_id AND u.id = ur.user_id`,
				p.WorkspaceID, r.RoleId,
			); err != nil {
				return err
			}
		}

		role, err := loadAdminRoleTx(ctx, tx, p.WorkspaceID, r.RoleId)
		if err != nil {
			return err
		}
		afterFields, afterRows, err := loadRolePoliciesTx(ctx, tx, p.WorkspaceID, r.RoleId, r.Resource)
		if err != nil {
			return err
		}
		resp.Role = role
		resp.FieldPolicies = afterFields
		resp.RowPolicies = afterRows

		return writeAdminAudit(ctx, tx, p, "admin_role_policies_updated", "sys_policies", r.RoleId, map[string]any{
			"roleCode":            code,
			"targetResource":      r.Resource,
			"beforeFieldPolicies": auditFieldPolicies(beforeFields),
			"afterFieldPolicies":  auditFieldPolicies(afterFields),
			"beforeRowPolicies":   auditRowPolicies(beforeRows),
			"afterRowPolicies":    auditRowPolicies(afterRows),
			"version":             role.Version,
			"membersInvalidated":  changed,
		})
	})
	return resp, err
}

// end of policies.go
