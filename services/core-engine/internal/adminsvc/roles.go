package adminsvc

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
)

func loadAdminRoleTx(ctx context.Context, tx pgx.Tx, workspaceID, roleID string) (*pb.AdminRole, error) {
	var role pb.AdminRole
	if err := tx.QueryRow(ctx, `
		SELECT r.id::text, r.workspace_id, r.code, r.name, r.permissions,
		       r.is_reserved, r.is_protected, r.version,
		       (SELECT COUNT(*)::int FROM forma_sys.sys_user_roles ur WHERE ur.workspace_id = r.workspace_id AND ur.role_id = r.id)
		FROM forma_sys.sys_roles r
		WHERE r.workspace_id = $1 AND r.id = $2::uuid`,
		workspaceID, roleID,
	).Scan(&role.Id, &role.WorkspaceId, &role.Code, &role.Name, &role.Permissions,
		&role.IsReserved, &role.IsProtected, &role.Version, &role.MemberCount); err != nil {
		return nil, err
	}
	return &role, nil
}

// roleTouchesProtectedOrSelfTx returns true if the role is held by actor themselves or any protected account.
func roleTouchesProtectedOrSelfTx(ctx context.Context, tx pgx.Tx, workspaceID, roleID, actorID string) (touchesSelf bool, touchesProtected bool, err error) {
	rows, err := tx.Query(ctx, `
		SELECT user_id::text FROM forma_sys.sys_user_roles
		WHERE workspace_id = $1 AND role_id = $2::uuid`,
		workspaceID, roleID,
	)
	if err != nil {
		return false, false, err
	}
	var memberIDs []string
	for rows.Next() {
		var uid string
		if err := rows.Scan(&uid); err != nil {
			rows.Close()
			return false, false, err
		}
		memberIDs = append(memberIDs, uid)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return false, false, err
	}
	for _, uid := range memberIDs {
		if uid == actorID {
			touchesSelf = true
		}
		prot, err := isProtectedUserTx(ctx, tx, workspaceID, uid)
		if err != nil {
			return false, false, err
		}
		if prot {
			touchesProtected = true
		}
	}
	return touchesSelf, touchesProtected, nil
}

func (s *Server) ListRoles(ctx context.Context, r *pb.ListRolesRequest) (*pb.ListRolesResponse, error) {
	resp := new(pb.ListRolesResponse)
	err := s.run(ctx, r, false, func(tx pgx.Tx, p gateway.Principal) error {
		rows, err := tx.Query(ctx, `
			SELECT r.id::text, r.workspace_id, r.code, r.name, r.permissions,
			       r.is_reserved, r.is_protected, r.version,
			       (SELECT COUNT(*)::int FROM forma_sys.sys_user_roles ur WHERE ur.workspace_id = r.workspace_id AND ur.role_id = r.id)
			FROM forma_sys.sys_roles r
			WHERE r.workspace_id = $1
			ORDER BY r.is_reserved DESC, r.code`, p.WorkspaceID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var role pb.AdminRole
			if err := rows.Scan(&role.Id, &role.WorkspaceId, &role.Code, &role.Name, &role.Permissions,
				&role.IsReserved, &role.IsProtected, &role.Version, &role.MemberCount); err != nil {
				return err
			}
			resp.Roles = append(resp.Roles, &role)
		}
		return rows.Err()
	})
	return resp, err
}

func (s *Server) CreateRole(ctx context.Context, r *pb.CreateRoleRequest) (*pb.CreateRoleResponse, error) {
	if !roleCodePattern.MatchString(r.Code) || gateway.IsReservedRole(r.Code) || len(r.Permissions) > 200 {
		return nil, errInvalid
	}
	name, err := validateDisplayName(r.Name)
	if err != nil {
		return nil, err
	}
	perms := slices.Clone(r.Permissions)
	if perms == nil {
		perms = []string{}
	}
	slices.Sort(perms)
	perms = slices.Compact(perms)

	resp := new(pb.CreateRoleResponse)
	err = s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		if err := callerMayDelegatePermissions(p, perms); err != nil {
			return err
		}
		protected := false
		for _, perm := range perms {
			if isProtectedPermission(perm) {
				protected = true
				break
			}
		}
		var roleID string
		if err := tx.QueryRow(ctx, `
			INSERT INTO forma_sys.sys_roles(workspace_id, code, name, permissions, is_reserved, is_protected)
			VALUES ($1, $2, $3, $4, false, $5)
			RETURNING id::text`,
			p.WorkspaceID, r.Code, name, perms, protected,
		).Scan(&roleID); err != nil {
			return err
		}
		role, err := loadAdminRoleTx(ctx, tx, p.WorkspaceID, roleID)
		if err != nil {
			return err
		}
		resp.Role = role
		return writeAdminAudit(ctx, tx, p, "admin_role_created", "sys_roles", roleID, map[string]any{
			"code":        role.Code,
			"permissions": role.Permissions,
			"version":     role.Version,
		})
	})
	return resp, err
}

func (s *Server) UpdateRole(ctx context.Context, r *pb.UpdateRoleRequest) (*pb.UpdateRoleResponse, error) {
	if !uuidPattern.MatchString(r.RoleId) || r.ExpectedVersion < 1 || len(r.Permissions) > 200 {
		return nil, errInvalid
	}
	name, err := validateDisplayName(r.Name)
	if err != nil {
		return nil, err
	}
	perms := slices.Clone(r.Permissions)
	if perms == nil {
		perms = []string{}
	}
	slices.Sort(perms)
	perms = slices.Compact(perms)

	resp := new(pb.UpdateRoleResponse)
	err = s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_roles", r.RoleId)
		var code string
		var isReserved, isProtected bool
		var currentVersion int32
		var oldPerms []string
		if err := tx.QueryRow(ctx, `
			SELECT code, is_reserved, is_protected, version, permissions
			FROM forma_sys.sys_roles
			WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`,
			p.WorkspaceID, r.RoleId,
		).Scan(&code, &isReserved, &isProtected, &currentVersion, &oldPerms); err != nil {
			return err
		}
		if isReserved || gateway.IsReservedRole(code) {
			return errDenied
		}
		if err := callerMayDelegatePermissions(p, perms); err != nil {
			return err
		}
		// Prevent editing own shared role or any role held by protected accounts by non-super-admins.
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

		nextProtected := false
		for _, perm := range perms {
			if isProtectedPermission(perm) {
				nextProtected = true
				break
			}
		}
		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_roles
			SET name = $1, permissions = $2, is_protected = $3, version = version + 1, updated_at = now()
			WHERE workspace_id = $4 AND id = $5::uuid`,
			name, perms, nextProtected, p.WorkspaceID, r.RoleId,
		); err != nil {
			return err
		}

		// If permissions changed (especially shrunk), bump auth_version of all members so old sessions/delegations invalidate immediately.
		if !slices.Equal(oldPerms, perms) {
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
		resp.Role = role
		return writeAdminAudit(ctx, tx, p, "admin_role_updated", "sys_roles", r.RoleId, map[string]any{
			"code":              role.Code,
			"beforePermissions": oldPerms,
			"afterPermissions":  role.Permissions,
			"version":           role.Version,
		})
	})
	return resp, err
}

func (s *Server) DeleteRole(ctx context.Context, r *pb.DeleteRoleRequest) (*pb.DeleteRoleResponse, error) {
	if !uuidPattern.MatchString(r.RoleId) || r.ExpectedVersion < 1 {
		return nil, errInvalid
	}
	err := s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_roles", r.RoleId)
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
		if touchesSelf || (!isSuperAdmin(p) && (isProtected || touchesProtected)) {
			return errDenied
		}
		if currentVersion != r.ExpectedVersion {
			return errConflict
		}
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
		if _, err := tx.Exec(ctx, `DELETE FROM forma_sys.sys_roles WHERE workspace_id = $1 AND id = $2::uuid`, p.WorkspaceID, r.RoleId); err != nil {
			return err
		}
		return writeAdminAudit(ctx, tx, p, "admin_role_deleted", "sys_roles", r.RoleId, map[string]any{
			"code":    code,
			"version": currentVersion,
		})
	})
	return &pb.DeleteRoleResponse{}, err
}

func (s *Server) GetPermissionCatalog(ctx context.Context, r *pb.GetPermissionCatalogRequest) (*pb.GetPermissionCatalogResponse, error) {
	resp := new(pb.GetPermissionCatalogResponse)
	err := s.run(ctx, r, false, func(tx pgx.Tx, p gateway.Principal) error {
		resp.Permissions = []*pb.PermissionItem{
			{Code: "sys:super_admin:manage", Label: "超级管理员身份管理", Category: "system_admin", ReservedOnly: true, Delegatable: false},
			{Code: "sys:model:manage", Label: "模型配置管理", Category: "system_admin", Delegatable: false},
			{Code: "sys:user:read", Label: "查看用户", Category: "system_admin", Delegatable: false},
			{Code: "sys:user:write", Label: "创建编辑与启停用户", Category: "system_admin", Delegatable: false},
			{Code: "sys:user:assign_role", Label: "分配普通角色", Category: "system_admin", Delegatable: false},
			{Code: "sys:user:reset_password", Label: "重置普通用户密码", Category: "system_admin", Delegatable: false},
			{Code: "sys:role:read", Label: "查看角色与权限目录", Category: "system_admin", Delegatable: false},
			{Code: "sys:role:write", Label: "维护普通角色", Category: "system_admin", Delegatable: false},
			{Code: "sys:policy:manage", Label: "字段与行策略管理", Category: "system_admin", Delegatable: false},
			{Code: "sys:audit:read", Label: "查看审计日志", Category: "system_admin", Delegatable: false},
			{Code: "sys:schema:propose", Label: "提交建模与视图变更提案", Category: "schema", Delegatable: true},
			{Code: "sys:schema:approve", Label: "审批发布业务变更提案", Category: "schema", Delegatable: true},
		}
		resp.AiCapabilities = []*pb.AiCapability{
			{
				CapabilityId: "system.users", Label: "用户管理", Category: "system_admin",
				BusinessSummary:     "在系统管理页面人工维护账号、启停与角色分配，AI 仅提供操作指引。",
				AiMode:              "guide_only",
				RequiredPermissions: []string{"sys:user:read"},
				DelegationScope:     "",
				DataScopeSummary:    "仅限授权管理员在可信管理界面访问",
				DenialMessage:       "账号与授权变更只允许有权的真人在系统管理页面人工完成。",
			},
			{
				CapabilityId: "system.roles", Label: "角色管理", Category: "system_admin",
				BusinessSummary:     "在系统管理页面人工维护普通角色与权限矩阵，严禁 AI 修改任何角色或管理员权限。",
				AiMode:              "guide_only",
				RequiredPermissions: []string{"sys:role:read"},
				DelegationScope:     "",
				DataScopeSummary:    "仅限授权管理员在可信管理界面访问",
				DenialMessage:       "角色与权限定义不可通过 AI 修改，请前往「系统管理 → 角色管理」人工操作。",
			},
			{
				CapabilityId: "system.policies", Label: "字段与行数据策略", Category: "system_admin",
				BusinessSummary:     "在系统管理页面人工维护角色的字段读写、脱敏策略与行级数据范围，不接受任意 SQL，严禁 AI 修改数据策略。",
				AiMode:              "guide_only",
				RequiredPermissions: []string{"sys:policy:manage"},
				DelegationScope:     "",
				DataScopeSummary:    "仅限持有策略管理权的真人在可信管理界面配置，实时同步列表、问答、导出与插件",
				DenialMessage:       "字段脱敏与行级数据策略不可通过 AI 修改，请前往「系统管理 → 角色管理 → 字段与行数据策略」人工配置。",
			},
			{
				CapabilityId: "system.effective_permissions", Label: "实际权限预览", Category: "system_admin",
				BusinessSummary:     "在用户管理页面只读预览目标账号多角色叠加后的最终权限来源、明文与脱敏变化、行范围及 AI 可用动作，不签发令牌且不读取业务行。",
				AiMode:              "guide_only",
				RequiredPermissions: []string{"sys:user:read", "sys:role:read"},
				DelegationScope:     "",
				DataScopeSummary:    "仅限授权管理员查看系统元数据，不签发目标令牌，不读取真实业务数据",
				DenialMessage:       "账号实际权限预览仅限管理员在「系统管理 → 用户管理」人工查看，AI 不可读取他人权限明细。",
			},
			{
				CapabilityId: "system.audit_logs", Label: "审计日志", Category: "system_admin",
				BusinessSummary:     "在系统管理页面只读检索操作审计与请求追踪记录。",
				AiMode:              "guide_only",
				RequiredPermissions: []string{"sys:audit:read"},
				DelegationScope:     "",
				DataScopeSummary:    "仅限持有审计查看权的管理员检索，不进入模型上下文",
				DenialMessage:       "审计日志仅限授权管理员在审计页面查看。",
			},
			{
				CapabilityId: "system.models", Label: "模型配置", Category: "system_admin",
				BusinessSummary:     "在系统管理页面人工配置模型地址、密钥与默认模型。",
				AiMode:              "guide_only",
				RequiredPermissions: []string{"sys:model:manage"},
				DelegationScope:     "",
				DataScopeSummary:    "仅限授权管理员访问，密钥密文存储不进入模型上下文",
				DenialMessage:       "模型配置仅限管理员在「系统管理 → 模型配置」页面人工维护。",
			},
		}

		// Dynamically derive permission tree and AI capability declarations from published Registry schemas.
		rows, err := tx.Query(ctx, `
			SELECT resource, display_name, current_revision
			FROM forma_sys.sys_schemas
			WHERE workspace_id = $1
			ORDER BY resource`, p.WorkspaceID)
		if err != nil {
			return err
		}
		defer rows.Close()
		verbs := [][2]string{
			{"read", "查看列表与详情"},
			{"create", "新增记录"},
			{"update", "编辑记录"},
			{"delete", "软删除记录"},
			{"export", "导出 Excel"},
			{"ai_query", "AI 只读智能问答"},
		}
		for rows.Next() {
			var res, display string
			var rev int32
			if err := rows.Scan(&res, &display, &rev); err != nil {
				return err
			}
			for _, v := range verbs {
				resp.Permissions = append(resp.Permissions, &pb.PermissionItem{
					Code:        fmt.Sprintf("app:%s:%s", res, v[0]),
					Label:       fmt.Sprintf("%s · %s", display, v[1]),
					Category:    "resource",
					Resource:    res,
					Delegatable: true,
				})
			}
			resp.AiCapabilities = append(resp.AiCapabilities,
				&pb.AiCapability{
					CapabilityId:        fmt.Sprintf("app.%s.query", res),
					Label:               fmt.Sprintf("%s · 只读问答", display),
					Category:            "business",
					Resource:            res,
					ActionId:            "list",
					Revision:            rev,
					BusinessSummary:     fmt.Sprintf("只读查询或聚合统计「%s」（%s）的业务数据。", display, res),
					AiMode:              "read_query",
					RequiredPermissions: []string{fmt.Sprintf("app:%s:read", res), fmt.Sprintf("app:%s:ai_query", res)},
					DelegationScope:     "query",
					DataScopeSummary:    "严格遵守当前用户的字段策略、脱敏规则与行级数据范围",
					DenialMessage:       fmt.Sprintf("当前账号无权通过 AI 查询「%s」，请联系管理员授权。", display),
				},
				&pb.AiCapability{
					CapabilityId:        fmt.Sprintf("app.%s.propose", res),
					Label:               fmt.Sprintf("%s · 结构变更提案", display),
					Category:            "business",
					Resource:            res,
					ActionId:            "propose",
					Revision:            rev,
					BusinessSummary:     fmt.Sprintf("为「%s」（%s）生成待人工审批的字段/视图/动作变更提案。", display, res),
					AiMode:              "business_proposal",
					RequiredPermissions: []string{"sys:schema:propose"},
					DelegationScope:     "generate",
					DataScopeSummary:    "仅基于授权元数据生成预览提案，人工批准前不改表",
					DenialMessage:       "当前账号无建模提案权限，请联系管理员。",
				},
			)
		}
		return rows.Err()
	})
	return resp, err
}

func (s *Server) ListAuditLogs(ctx context.Context, r *pb.ListAuditLogsRequest) (*pb.ListAuditLogsResponse, error) {
	page := r.Page
	if page < 1 {
		page = 1
	}
	pageSize := r.PageSize
	if pageSize < 1 {
		pageSize = 20
	}
	if pageSize > 100 {
		pageSize = 100
	}
	roleCode := strings.TrimSpace(r.RoleCode)
	if roleCode != "" && !roleCodePattern.MatchString(roleCode) {
		return nil, errInvalid
	}

	var fromTS, toTS *time.Time
	if v := strings.TrimSpace(r.FromTime); v != "" {
		ts, err := time.Parse(time.RFC3339, v)
		if err != nil {
			return nil, errInvalid
		}
		fromTS = &ts
	}
	if v := strings.TrimSpace(r.ToTime); v != "" {
		ts, err := time.Parse(time.RFC3339, v)
		if err != nil {
			return nil, errInvalid
		}
		toTS = &ts
	}
	if fromTS != nil && toTS != nil && fromTS.After(*toTS) {
		return nil, errInvalid
	}

	resp := new(pb.ListAuditLogsResponse)
	err := s.run(ctx, r, false, func(tx pgx.Tx, p gateway.Principal) error {
		where := []string{"a.workspace_id = $1"}
		args := []any{p.WorkspaceID}
		if v := strings.TrimSpace(r.ActorId); v != "" {
			escaped := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(strings.ToLower(v))
			args = append(args, v, "%"+escaped+"%")
			exactIdx := len(args) - 1
			likeIdx := len(args)
			where = append(where, fmt.Sprintf(
				"(a.actor_id = $%d OR lower(COALESCE(u.email, '')) LIKE $%d ESCAPE '\\' OR lower(COALESCE(u.display_name, '')) LIKE $%d ESCAPE '\\')",
				exactIdx, likeIdx, likeIdx,
			))
		}
		if roleCode != "" {
			args = append(args, roleCode)
			idx := len(args)
			where = append(where, fmt.Sprintf(`(
				EXISTS (
					SELECT 1
					FROM forma_sys.sys_user_roles ur
					JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
					WHERE ur.workspace_id = a.workspace_id
					  AND ur.user_id::text = a.actor_id
					  AND r.code = $%d
				)
				OR a.metadata->>'code' = $%d
				OR a.metadata->>'roleCode' = $%d
				OR (jsonb_typeof(a.metadata->'roles') = 'array' AND a.metadata->'roles' ? $%d)
				OR (jsonb_typeof(a.metadata->'beforeRoles') = 'array' AND a.metadata->'beforeRoles' ? $%d)
				OR (jsonb_typeof(a.metadata->'afterRoles') = 'array' AND a.metadata->'afterRoles' ? $%d)
				OR (
					a.resource IN ('sys_roles', 'sys_policies')
					AND EXISTS (
						SELECT 1 FROM forma_sys.sys_roles r
						WHERE r.workspace_id = a.workspace_id AND r.code = $%d AND r.id::text = a.target_id
					)
				)
			)`, idx, idx, idx, idx, idx, idx, idx))
		}
		if v := strings.TrimSpace(r.Action); v != "" {
			args = append(args, v)
			where = append(where, fmt.Sprintf("a.action = $%d", len(args)))
		}
		if v := strings.TrimSpace(r.Resource); v != "" {
			args = append(args, v)
			where = append(where, fmt.Sprintf("a.resource = $%d", len(args)))
		}
		if v := strings.TrimSpace(r.Result); v != "" {
			if strings.EqualFold(v, "FAILED") {
				where = append(where, "COALESCE(a.metadata->>'result', '') <> 'OK'")
			} else {
				args = append(args, v)
				where = append(where, fmt.Sprintf("a.metadata->>'result' = $%d", len(args)))
			}
		}
		if v := strings.TrimSpace(r.RequestId); v != "" {
			args = append(args, v)
			where = append(where, fmt.Sprintf("a.request_id = $%d", len(args)))
		}
		if fromTS != nil {
			args = append(args, *fromTS)
			where = append(where, fmt.Sprintf("a.created_at >= $%d", len(args)))
		}
		if toTS != nil {
			args = append(args, *toTS)
			where = append(where, fmt.Sprintf("a.created_at <= $%d", len(args)))
		}
		filterSQL := strings.Join(where, " AND ")

		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM forma_sys.sys_audit_logs a
			LEFT JOIN forma_sys.sys_users u
			       ON u.workspace_id = a.workspace_id AND u.id::text = a.actor_id
			WHERE `+filterSQL, args...,
		).Scan(&resp.Total); err != nil {
			return err
		}
		limitIdx := len(args) + 1
		offsetIdx := len(args) + 2
		args = append(args, pageSize, (page-1)*pageSize)

		rows, err := tx.Query(ctx, fmt.Sprintf(`
			SELECT a.id, a.workspace_id, a.actor_id, a.action, a.resource,
			       COALESCE(a.target_id, ''), COALESCE(a.request_id, ''), a.metadata, a.created_at,
			       COALESCE(u.email, ''), COALESCE(u.display_name, ''),
			       COALESCE(ARRAY(
			           SELECT r.code
			           FROM forma_sys.sys_user_roles ur
			           JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
			           WHERE ur.workspace_id = a.workspace_id AND ur.user_id::text = a.actor_id
			           ORDER BY r.is_reserved DESC, r.code
			       ), ARRAY[]::text[])
			FROM forma_sys.sys_audit_logs a
			LEFT JOIN forma_sys.sys_users u
			       ON u.workspace_id = a.workspace_id AND u.id::text = a.actor_id
			WHERE %s
			ORDER BY a.id DESC
			LIMIT $%d OFFSET $%d`, filterSQL, limitIdx, offsetIdx), args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var item pb.AuditLogEntry
			var createdAt time.Time
			if err := rows.Scan(
				&item.Id, &item.WorkspaceId, &item.ActorId, &item.Action, &item.Resource,
				&item.TargetId, &item.RequestId, &item.MetadataJson, &createdAt,
				&item.ActorEmail, &item.ActorDisplayName, &item.ActorRoles,
			); err != nil {
				return err
			}
			item.CreatedAt = createdAt.UTC().Format(time.RFC3339)
			resp.Items = append(resp.Items, &item)
		}
		return rows.Err()
	})
	return resp, err
}
