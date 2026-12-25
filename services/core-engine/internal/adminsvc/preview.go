package adminsvc

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
)

var staticPermissionMeta = map[string]struct {
	Label    string
	Category string
}{
	"sys:super_admin:manage":  {Label: "超级管理员身份管理", Category: "system_admin"},
	"sys:model:manage":        {Label: "模型配置管理", Category: "system_admin"},
	"sys:user:read":           {Label: "查看用户", Category: "system_admin"},
	"sys:user:write":          {Label: "创建编辑与启停用户", Category: "system_admin"},
	"sys:user:assign_role":    {Label: "分配普通角色", Category: "system_admin"},
	"sys:user:reset_password": {Label: "重置普通用户密码", Category: "system_admin"},
	"sys:role:read":           {Label: "查看角色与权限目录", Category: "system_admin"},
	"sys:role:write":          {Label: "维护普通角色", Category: "system_admin"},
	"sys:policy:manage":       {Label: "字段与行策略管理", Category: "system_admin"},
	"sys:audit:read":          {Label: "查看审计日志", Category: "system_admin"},
	"sys:schema:propose":      {Label: "提交建模与视图变更提案", Category: "schema"},
	"sys:schema:approve":      {Label: "审批发布业务变更提案", Category: "schema"},
}

var resourceVerbMeta = [][2]string{
	{"read", "查看列表与详情"},
	{"create", "新增记录"},
	{"update", "编辑记录"},
	{"delete", "软删除记录"},
	{"export", "导出 Excel"},
	{"ai_query", "AI 只读智能问答"},
}

type publishedResourceSnapshot struct {
	Resource    string
	DisplayName string
	Revision    int32
	Fields      []*pb.ResourceFieldMeta
	FieldByName map[string]publishedFieldInfo
}

func formatRuleReadable(fieldName, operator string, vals []any) string {
	parts := make([]string, 0, len(vals))
	for _, v := range vals {
		b, _ := json.Marshal(v)
		parts = append(parts, string(b))
	}
	switch operator {
	case "eq":
		return fmt.Sprintf("%s = %s", fieldName, strings.Join(parts, ""))
	case "neq":
		return fmt.Sprintf("%s != %s", fieldName, strings.Join(parts, ""))
	case "in":
		return fmt.Sprintf("%s in [%s]", fieldName, strings.Join(parts, ", "))
	default:
		return fmt.Sprintf("%s %s %v", fieldName, operator, vals)
	}
}

func formatGroupReadable(g *pb.EffectiveRowGroup) string {
	clauses := make([]string, 0, len(g.Rules))
	for _, r := range g.Rules {
		var vals []any
		_ = json.Unmarshal([]byte(r.ValuesJson), &vals)
		clauses = append(clauses, formatRuleReadable(r.FieldName, r.Operator, vals))
	}
	return fmt.Sprintf("%s(%s)", g.RoleCode, strings.Join(clauses, " AND "))
}

// PreviewEffectivePermissions computes a target user's final merged permissions, field
// plaintext/masking outcomes, row-level data scope, and AI executable capabilities purely
// from forma_sys metadata tables. It NEVER issues tokens for the target user and NEVER
// queries any business data table.
func (s *Server) PreviewEffectivePermissions(ctx context.Context, r *pb.PreviewEffectivePermissionsRequest) (*pb.PreviewEffectivePermissionsResponse, error) {
	if !uuidPattern.MatchString(r.UserId) {
		return nil, errInvalid
	}
	if r.Resource != "" && !gateway.ValidResource(r.Resource) {
		return nil, errInvalid
	}

	resp := &pb.PreviewEffectivePermissionsResponse{
		IssuedTargetToken:   false,
		QueriedBusinessRows: false,
	}

	err := s.run(ctx, r, false, func(tx pgx.Tx, p gateway.Principal) error {
		targetUser, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		resp.User = targetUser
		resp.AccountActive = targetUser.Status == "active"

		// 1. Load target user's attached roles from forma_sys only.
		roleRows, err := tx.Query(ctx, `
			SELECT r.id::text, r.code, r.name, r.permissions, r.is_reserved, r.is_protected
			FROM forma_sys.sys_user_roles ur
			JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
			WHERE ur.workspace_id = $1 AND ur.user_id = $2::uuid
			ORDER BY r.is_reserved DESC, r.code`,
			p.WorkspaceID, r.UserId,
		)
		if err != nil {
			return err
		}
		defer roleRows.Close()

		target := gateway.Principal{
			UserID:      targetUser.Id,
			WorkspaceID: targetUser.WorkspaceId,
			Service:     "bff",
			Scope:       "human",
		}
		roleIDs := make([]string, 0)
		roleCodeByID := make(map[string]string)

		for roleRows.Next() {
			var rid, code, name string
			var perms []string
			var isReserved, isProtected bool
			if err := roleRows.Scan(&rid, &code, &name, &perms, &isReserved, &isProtected); err != nil {
				return err
			}
			var wildcards []string
			for _, perm := range perms {
				if strings.HasPrefix(perm, "app:*:") {
					wildcards = append(wildcards, perm)
				}
			}
			slices.Sort(perms)
			slices.Sort(wildcards)
			resp.Roles = append(resp.Roles, &pb.EffectiveRoleSummary{
				Id:                  rid,
				Code:                code,
				Name:                name,
				IsReserved:          isReserved,
				IsProtected:         isProtected,
				Permissions:         perms,
				WildcardPermissions: wildcards,
			})
			roleIDs = append(roleIDs, rid)
			roleCodeByID[rid] = code
			target.Roles = append(target.Roles, code)
			target.Permissions = append(target.Permissions, perms...)
			target.RoleGrants = append(target.RoleGrants, gateway.RoleGrant{
				ID:          rid,
				Code:        code,
				Permissions: perms,
			})
		}
		if err := roleRows.Err(); err != nil {
			return err
		}

		// 2. Load target user's field & row policies from forma_sys only (no business tables!).
		if len(roleIDs) > 0 {
			frows, err := tx.Query(ctx, `
				SELECT role_id::text, resource, field_name, can_read, can_write, mask_strategy
				FROM forma_sys.sys_field_policies
				WHERE workspace_id = $1 AND role_id = ANY($2::uuid[])
				ORDER BY resource, field_name, role_id`,
				p.WorkspaceID, roleIDs,
			)
			if err != nil {
				return err
			}
			defer frows.Close()
			for frows.Next() {
				var fp gateway.FieldPolicy
				var mask string
				if err := frows.Scan(&fp.RoleID, &fp.Resource, &fp.FieldName, &fp.CanRead, &fp.CanWrite, &mask); err != nil {
					return err
				}
				fp.MaskStrategy = gateway.MaskStrategy(mask)
				if !gateway.ValidMaskStrategy(fp.MaskStrategy) {
					fp.MaskStrategy = gateway.MaskFull
				}
				target.FieldPolicies = append(target.FieldPolicies, fp)
			}
			if err := frows.Err(); err != nil {
				return err
			}

			rrows, err := tx.Query(ctx, `
				SELECT role_id::text, resource, field_name, operator, values_json
				FROM forma_sys.sys_row_policies
				WHERE workspace_id = $1 AND role_id = ANY($2::uuid[])
				ORDER BY resource, role_id, id`,
				p.WorkspaceID, roleIDs,
			)
			if err != nil {
				return err
			}
			defer rrows.Close()
			for rrows.Next() {
				var rp gateway.RowPolicy
				var rawValues []byte
				if err := rrows.Scan(&rp.RoleID, &rp.Resource, &rp.FieldName, &rp.Operator, &rawValues); err != nil {
					return err
				}
				if err := json.Unmarshal(rawValues, &rp.Values); err != nil {
					return err
				}
				target.RowPolicies = append(target.RowPolicies, rp)
			}
			if err := rrows.Err(); err != nil {
				return err
			}
		}

		// 3. Load published schemas from forma_sys.sys_schemas only (zero business rows read!).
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

		var snapshots []publishedResourceSnapshot
		for srows.Next() {
			var res, display string
			var rev int32
			var dataSchema map[string]any
			if err := srows.Scan(&res, &display, &rev, &dataSchema); err != nil {
				return err
			}
			fields, byName := parsePublishedSchemaFields(dataSchema)
			snapshots = append(snapshots, publishedResourceSnapshot{
				Resource:    res,
				DisplayName: display,
				Revision:    rev,
				Fields:      fields,
				FieldByName: byName,
			})
		}
		if err := srows.Err(); err != nil {
			return err
		}

		// Helper: find which attached roles grant a concrete permission code (exact or via wildcard).
		sourcesForPermission := func(code string) (exact []string, wild []string) {
			var wildCode string
			if strings.HasPrefix(code, "app:") {
				parts := strings.Split(code, ":")
				if len(parts) == 3 && parts[1] != "*" {
					wildCode = "app:*:" + parts[2]
				}
			}
			for _, rg := range target.RoleGrants {
				if slices.Contains(rg.Permissions, code) {
					exact = append(exact, rg.Code)
				}
				if wildCode != "" && slices.Contains(rg.Permissions, wildCode) {
					wild = append(wild, rg.Code)
				}
			}
			slices.Sort(exact)
			exact = slices.Compact(exact)
			slices.Sort(wild)
			wild = slices.Compact(wild)
			return exact, wild
		}

		// 4. Build merged effective permission source list (system, schema, field, and concrete published resources).
		seenPerm := make(map[string]bool)
		addPermSource := func(code, label, category, resource string) {
			if seenPerm[code] {
				return
			}
			exact, wild := sourcesForPermission(code)
			if len(exact) == 0 && len(wild) == 0 {
				return
			}
			// Respect runtime coupling: app:<r>:export and app:<r>:ai_query require app:<r>:read.
			if strings.HasPrefix(code, "app:") && !target.Allows(code) {
				return
			}
			seenPerm[code] = true
			combined := slices.Clone(exact)
			for _, w := range wild {
				if !slices.Contains(combined, w) {
					combined = append(combined, w)
				}
			}
			slices.Sort(combined)
			resp.Permissions = append(resp.Permissions, &pb.EffectivePermissionSource{
				Code:              code,
				Label:             label,
				Category:          category,
				Resource:          resource,
				SourceRoleCodes:   combined,
				ViaWildcard:       len(wild) > 0,
				WildcardRoleCodes: wild,
			})
		}

		// System & schema permissions in deterministic order.
		staticOrder := []string{
			"sys:super_admin:manage", "sys:model:manage",
			"sys:user:read", "sys:user:write", "sys:user:assign_role", "sys:user:reset_password",
			"sys:role:read", "sys:role:write", "sys:policy:manage", "sys:audit:read",
			"sys:schema:propose", "sys:schema:approve",
		}
		for _, code := range staticOrder {
			meta := staticPermissionMeta[code]
			addPermSource(code, meta.Label, meta.Category, "")
		}
		// Concrete permissions on published resources (including wildcard expansion).
		for _, snap := range snapshots {
			for _, v := range resourceVerbMeta {
				code := fmt.Sprintf("app:%s:%s", snap.Resource, v[0])
				label := fmt.Sprintf("%s · %s", snap.DisplayName, v[1])
				addPermSource(code, label, "resource", snap.Resource)
			}
		}
		// Explicit sensitive field permissions held by any role.
		var fieldPerms []string
		for _, perm := range target.Permissions {
			if strings.HasPrefix(perm, "field:") {
				fieldPerms = append(fieldPerms, perm)
			}
		}
		slices.Sort(fieldPerms)
		fieldPerms = slices.Compact(fieldPerms)
		for _, fp := range fieldPerms {
			addPermSource(fp, "敏感字段授权 · "+fp, "field", "")
		}

		// 5. Build per-resource merged field/mask/row scope views.
		resourceSummaryMap := make(map[string]string, len(snapshots))
		resourceFailClosed := make(map[string]bool, len(snapshots))

		for _, snap := range snapshots {
			res := snap.Resource
			canRead := target.Allows("app:" + res + ":read")
			canCreate := target.Allows("app:" + res + ":create")
			canUpdate := target.Allows("app:" + res + ":update")
			canDelete := target.Allows("app:" + res + ":delete")
			canExport := target.Allows("app:" + res + ":export")
			canAiQuery := target.Allows("app:" + res + ":ai_query")

			maskedFieldNames := make([]string, 0)
			hiddenFieldNames := make([]string, 0)
			unmaskedByMergeFields := make([]string, 0)
			fieldAccessList := make([]*pb.EffectiveFieldAccess, 0, len(snap.Fields))

			for _, f := range snap.Fields {
				if f.Deprecated {
					continue
				}
				fCanRead := target.AllowsFieldNamed(res, f.Name, "read", f.PermissionKey)
				fCanWrite := !f.SystemManaged && (target.AllowsFieldNamed(res, f.Name, "create", f.PermissionKey) ||
					target.AllowsFieldNamed(res, f.Name, "update", f.PermissionKey))
				fCanFilter := target.AllowsFieldNamed(res, f.Name, "filter", f.PermissionKey)
				effMask := target.FieldMask(res, f.Name)

				var sources []*pb.FieldPolicySource
				hadMaskedSource := false
				hadUnmaskedSource := false
				for _, fp := range target.FieldPolicies {
					if fp.Resource == res && fp.FieldName == f.Name {
						rc := roleCodeByID[fp.RoleID]
						sources = append(sources, &pb.FieldPolicySource{
							RoleCode:     rc,
							CanRead:      fp.CanRead,
							CanWrite:     fp.CanWrite,
							MaskStrategy: string(fp.MaskStrategy),
						})
						if fp.CanRead {
							if fp.MaskStrategy == gateway.MaskNone {
								hadUnmaskedSource = true
							} else {
								hadMaskedSource = true
							}
						}
					}
				}

				var resolution, explanation string
				switch {
				case !canRead:
					resolution = "denied_by_resource"
					explanation = "无该资源读取权限"
					effMask = gateway.MaskNone
				case f.PermissionKey != "" && !target.Allows("field:"+f.PermissionKey+":read"):
					resolution = "denied_by_sensitive_grant"
					explanation = fmt.Sprintf("缺少敏感字段显式授权 field:%s:read", f.PermissionKey)
					effMask = gateway.MaskNone
					hiddenFieldNames = append(hiddenFieldNames, f.Name)
				case !fCanRead:
					resolution = "hidden_by_field_policy"
					explanation = "被角色字段策略设为不可读（隐藏）"
					effMask = gateway.MaskNone
					hiddenFieldNames = append(hiddenFieldNames, f.Name)
				case effMask != gateway.MaskNone:
					resolution = "masked"
					explanation = fmt.Sprintf("应用脱敏策略（%s），列表/问答/导出/插件输出脱敏值并禁止筛选、排序与聚合", effMask)
					maskedFieldNames = append(maskedFieldNames, f.Name)
				case hadMaskedSource && hadUnmaskedSource:
					resolution = "unmasked_by_merge"
					explanation = "多角色合并由脱敏变为明文：存在角色配置了脱敏，但叠加了允许不脱敏（none）读取的角色，最终输出明文"
					unmaskedByMergeFields = append(unmaskedByMergeFields, f.Name)
				default:
					resolution = "default_plaintext"
					if len(sources) > 0 {
						explanation = "显式字段策略允许明文可读"
					} else {
						explanation = "默认明文可读（未配置脱敏覆盖）"
					}
				}

				fieldAccessList = append(fieldAccessList, &pb.EffectiveFieldAccess{
					FieldName:              f.Name,
					Label:                  f.Label,
					Type:                   f.Type,
					PermissionKey:          f.PermissionKey,
					SystemManaged:          f.SystemManaged,
					CanRead:                fCanRead,
					CanWrite:               fCanWrite,
					CanFilterSortAggregate: fCanFilter,
					EffectiveMaskStrategy:  string(effMask),
					MaskResolution:         resolution,
					Explanation:            explanation,
					RoleSources:            sources,
				})
			}

			// Row scope analysis using gateway.Principal.AnalyzeRowScope (exact runtime parity).
			rowScope := &pb.EffectiveRowScope{}
			if !canRead {
				rowScope.Mode = "denied"
				rowScope.Summary = "无该资源读取权限，不可访问任何业务记录"
			} else {
				analysis := target.AnalyzeRowScope(res, "read")
				rowScope.UnrestrictedByRoles = slices.Clone(analysis.UnrestrictedByRoles)
				failClosed := false

				convertGroup := func(g gateway.RoleRowGroup, kind string) *pb.EffectiveRowGroup {
					out := &pb.EffectiveRowGroup{RoleCode: g.RoleCode, Kind: kind}
					for _, rp := range g.Policies {
						info, ok := snap.FieldByName[rp.FieldName]
						if !ok || info.Meta.Deprecated {
							failClosed = true
						}
						rawOrig, _ := json.Marshal(rp.Values)
						resolved := make([]any, 0, len(rp.Values))
						for _, v := range rp.Values {
							resolved = append(resolved, target.ResolvePolicyValue(v))
						}
						rawResolved, _ := json.Marshal(resolved)
						out.Rules = append(out.Rules, &pb.EffectiveRowRule{
							FieldName:          rp.FieldName,
							Operator:           rp.Operator,
							ValuesJson:         string(rawOrig),
							ResolvedValuesJson: string(rawResolved),
						})
					}
					return out
				}
				for _, g := range analysis.GrantingGroups {
					rowScope.GrantingGroups = append(rowScope.GrantingGroups, convertGroup(g, "granting"))
				}
				for _, g := range analysis.RestrictionGroups {
					rowScope.RestrictionGroups = append(rowScope.RestrictionGroups, convertGroup(g, "restriction"))
				}

				switch {
				case failClosed:
					rowScope.Mode = "fail_closed"
					rowScope.Summary = "行策略引用了已停用或不存在的字段，运行时按默认拒绝（fail-closed）阻断访问"
					resourceFailClosed[res] = true
				case analysis.Unrestricted && len(rowScope.RestrictionGroups) == 0:
					rowScope.Mode = "unrestricted"
					if len(rowScope.GrantingGroups) > 0 {
						rowScope.Summary = fmt.Sprintf(
							"多角色合并后放宽为全部行：虽然部分角色配置了行限制，但角色 [%s] 授予了无行限制的读取权限",
							strings.Join(rowScope.UnrestrictedByRoles, ", "),
						)
					} else {
						rowScope.Summary = "无行级过滤限制，按字段策略可见全部记录"
					}
				default:
					rowScope.Mode = "restricted"
					var segments []string
					if !analysis.Unrestricted && len(rowScope.GrantingGroups) > 0 {
						orParts := make([]string, 0, len(rowScope.GrantingGroups))
						for _, g := range rowScope.GrantingGroups {
							orParts = append(orParts, formatGroupReadable(g))
						}
						segments = append(segments, "授权角色并集（OR）："+strings.Join(orParts, " OR "))
					} else if analysis.Unrestricted {
						segments = append(segments, fmt.Sprintf("授权角色 [%s] 无行限制", strings.Join(rowScope.UnrestrictedByRoles, ", ")))
					}
					if len(rowScope.RestrictionGroups) > 0 {
						andParts := make([]string, 0, len(rowScope.RestrictionGroups))
						for _, g := range rowScope.RestrictionGroups {
							andParts = append(andParts, formatGroupReadable(g))
						}
						segments = append(segments, "附加限制角色交集（AND）："+strings.Join(andParts, " AND "))
					}
					rowScope.Summary = strings.Join(segments, "；且同时满足 ")
				}
			}

			// Build concise data scope summary for AI capability entries.
			scopeBits := []string{rowScope.Summary}
			if len(maskedFieldNames) > 0 {
				scopeBits = append(scopeBits, fmt.Sprintf("脱敏字段：%s", strings.Join(maskedFieldNames, ", ")))
			}
			if len(unmaskedByMergeFields) > 0 {
				scopeBits = append(scopeBits, fmt.Sprintf("多角色合并变为明文：%s", strings.Join(unmaskedByMergeFields, ", ")))
			}
			if len(hiddenFieldNames) > 0 {
				scopeBits = append(scopeBits, fmt.Sprintf("隐藏字段：%s", strings.Join(hiddenFieldNames, ", ")))
			}
			resourceSummaryMap[res] = strings.Join(scopeBits, "｜")

			resp.Resources = append(resp.Resources, &pb.EffectiveResourceAccess{
				Resource:    res,
				DisplayName: snap.DisplayName,
				Revision:    snap.Revision,
				CanRead:     canRead,
				CanCreate:   canCreate,
				CanUpdate:   canUpdate,
				CanDelete:   canDelete,
				CanExport:   canExport,
				CanAiQuery:  canAiQuery,
				Fields:      fieldAccessList,
				RowScope:    rowScope,
			})
		}

		// 6. Build effective AI capability preview (fixed admin guide_only + dynamic business actions).
		fixedAdminCaps := []struct {
			ID, Label string
			Reqs      []string
			Summary   string
		}{
			{"system.users", "用户管理", []string{"sys:user:read"}, "仅限管理员在系统管理界面人工操作，AI 永远禁止修改账号或管理员身份"},
			{"system.roles", "角色管理", []string{"sys:role:read"}, "仅限管理员在系统管理界面人工维护普通角色，AI 仅可引导"},
			{"system.policies", "字段与行数据策略", []string{"sys:policy:manage"}, "仅限管理员在系统管理界面维护字段脱敏与行范围，AI 仅可引导"},
			{"system.effective_permissions", "实际权限预览", []string{"sys:user:read", "sys:role:read"}, "仅限管理员在用户管理界面只读查看，AI 不可读取他人权限明细"},
			{"system.audit_logs", "审计日志", []string{"sys:audit:read"}, "仅限管理员在审计页面只读检索，不进入模型上下文"},
			{"system.models", "模型配置", []string{"sys:model:manage"}, "仅限管理员在模型配置页面人工维护，AI 不可接触密钥"},
		}
		for _, fc := range fixedAdminCaps {
			var missing, matched []string
			for _, reqPerm := range fc.Reqs {
				if !target.Allows(reqPerm) {
					missing = append(missing, reqPerm)
				} else {
					ex, wd := sourcesForPermission(reqPerm)
					for _, rc := range append(ex, wd...) {
						if !slices.Contains(matched, rc) {
							matched = append(matched, rc)
						}
					}
				}
			}
			slices.Sort(matched)
			resp.AiCapabilities = append(resp.AiCapabilities, &pb.EffectiveAiCapability{
				CapabilityId:        fc.ID,
				Label:               fc.Label,
				Category:            "system_admin",
				AiMode:              "guide_only",
				DelegationScope:     "",
				Allowed:             false,
				RequiredPermissions: fc.Reqs,
				MissingPermissions:  missing,
				SourceRoleCodes:     matched,
				DataScopeSummary:    fc.Summary,
				Reason:              "平台管理能力强制为仅引导（guide_only），AI 永远不能代为执行",
			})
		}

		for _, snap := range snapshots {
			res := snap.Resource
			businessCaps := []struct {
				ID, Label, ActionID, Mode, Scope string
				Reqs                             []string
				DataBound                        bool
			}{
				{
					ID: fmt.Sprintf("app.%s.query", res), Label: fmt.Sprintf("%s · AI 只读问答", snap.DisplayName),
					ActionID: "list", Mode: "read_query", Scope: "query",
					Reqs: []string{fmt.Sprintf("app:%s:read", res), fmt.Sprintf("app:%s:ai_query", res)}, DataBound: true,
				},
				{
					ID: fmt.Sprintf("app.%s.export", res), Label: fmt.Sprintf("%s · 受控导出", snap.DisplayName),
					ActionID: "export", Mode: "controlled_export", Scope: "export",
					Reqs: []string{fmt.Sprintf("app:%s:read", res), fmt.Sprintf("app:%s:export", res)}, DataBound: true,
				},
				{
					ID: fmt.Sprintf("app.%s.propose", res), Label: fmt.Sprintf("%s · 结构变更提案", snap.DisplayName),
					ActionID: "propose", Mode: "business_proposal", Scope: "generate",
					Reqs: []string{"sys:schema:propose"}, DataBound: false,
				},
			}
			for _, bc := range businessCaps {
				var missing, matched []string
				for _, reqPerm := range bc.Reqs {
					if !target.Allows(reqPerm) {
						missing = append(missing, reqPerm)
					} else {
						ex, wd := sourcesForPermission(reqPerm)
						for _, rc := range append(ex, wd...) {
							if !slices.Contains(matched, rc) {
								matched = append(matched, rc)
							}
						}
					}
				}
				slices.Sort(matched)
				allowed := resp.AccountActive && len(missing) == 0 && !(bc.DataBound && resourceFailClosed[res])
				var reason string
				switch {
				case !resp.AccountActive:
					reason = "目标账号已停用，运行时禁止签发会话与任何 AI 委托"
				case len(missing) > 0:
					reason = fmt.Sprintf("缺少必需权限：%s", strings.Join(missing, ", "))
				case bc.DataBound && resourceFailClosed[res]:
					reason = "行策略引用已停用字段，按默认拒绝（fail-closed）阻断 AI 访问"
				default:
					reason = fmt.Sprintf("已通过权限合并校验，运行时经 %s 委托受控执行", bc.Scope)
				}
				scopeText := "仅基于授权元数据生成待人工审批提案，批准前不改表"
				if bc.DataBound {
					scopeText = resourceSummaryMap[res]
				}
				resp.AiCapabilities = append(resp.AiCapabilities, &pb.EffectiveAiCapability{
					CapabilityId:        bc.ID,
					Label:               bc.Label,
					Category:            "business",
					Resource:            res,
					ActionId:            bc.ActionID,
					AiMode:              bc.Mode,
					DelegationScope:     bc.Scope,
					Allowed:             allowed,
					RequiredPermissions: bc.Reqs,
					MissingPermissions:  missing,
					SourceRoleCodes:     matched,
					DataScopeSummary:    scopeText,
					Reason:              reason,
				})
			}
		}

		return nil
	})
	return resp, err
}
