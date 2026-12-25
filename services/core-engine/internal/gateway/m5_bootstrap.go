package gateway

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// ErrLastSuperAdmin is returned when a status or role change would leave zero active loginable super_admin users.
var ErrLastSuperAdmin = status.Error(codes.FailedPrecondition, "at least one active super_admin must remain")

var superAdminPermissions = []string{
	"sys:super_admin:manage",
	"sys:model:manage",
	"sys:user:read",
	"sys:user:write",
	"sys:user:assign_role",
	"sys:user:reset_password",
	"sys:role:read",
	"sys:role:write",
	"sys:policy:manage",
	"sys:audit:read",
	"sys:schema:propose",
	"sys:schema:approve",
	"app:*:read",
	"app:*:create",
	"app:*:update",
	"app:*:delete",
	"app:*:export",
	"app:*:ai_query",
}

type presetRole struct {
	code        string
	name        string
	permissions []string
	reserved    bool
	protected   bool
}

var defaultPresetRoles = []presetRole{
	{code: "app_admin", name: "应用管理员", permissions: []string{"sys:schema:propose"}},
	{code: "approver", name: "审批人员", permissions: []string{"sys:schema:approve"}},
	{code: "operator", name: "业务人员", permissions: []string{}},
	{code: "viewer", name: "只读人员", permissions: []string{}},
}

// lockWorkspaceAuth serializes all super_admin/account status and role mutations across Web, batch, and CLI.
func lockWorkspaceAuth(ctx context.Context, tx pgx.Tx, workspaceID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('forma:auth:' || $1::text, 0))`, workspaceID)
	return err
}

func countActiveSuperAdmins(ctx context.Context, tx pgx.Tx, workspaceID string, excludeUserIDs []string) (totalActive int, remainingActive int, err error) {
	if err = tx.QueryRow(ctx, `
		SELECT COUNT(DISTINCT u.id)
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur ON ur.workspace_id = u.workspace_id AND ur.user_id = u.id
		JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
		WHERE u.workspace_id = $1 AND r.code = 'super_admin' AND u.status = 'active'`,
		workspaceID,
	).Scan(&totalActive); err != nil {
		return 0, 0, err
	}
	if len(excludeUserIDs) == 0 {
		return totalActive, totalActive, nil
	}
	if err = tx.QueryRow(ctx, `
		SELECT COUNT(DISTINCT u.id)
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur ON ur.workspace_id = u.workspace_id AND ur.user_id = u.id
		JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
		WHERE u.workspace_id = $1 AND r.code = 'super_admin' AND u.status = 'active'
		  AND NOT (u.id = ANY($2::uuid[]))`,
		workspaceID, excludeUserIDs,
	).Scan(&remainingActive); err != nil {
		return 0, 0, err
	}
	return totalActive, remainingActive, nil
}

func ensurePresetRoles(ctx context.Context, tx pgx.Tx, workspaceID string, superPerms []string) (superRoleID string, err error) {
	if err = tx.QueryRow(ctx, `
		INSERT INTO forma_sys.sys_roles(workspace_id, code, name, permissions, is_reserved, is_protected)
		VALUES ($1, 'super_admin', '超级管理员', $2, true, true)
		ON CONFLICT (workspace_id, code) DO UPDATE
		SET is_reserved = true, is_protected = true
		RETURNING id::text`,
		workspaceID, superPerms,
	).Scan(&superRoleID); err != nil {
		return "", err
	}
	for _, preset := range defaultPresetRoles {
		if _, err = tx.Exec(ctx, `
			INSERT INTO forma_sys.sys_roles(workspace_id, code, name, permissions, is_reserved, is_protected)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (workspace_id, code) DO NOTHING`,
			workspaceID, preset.code, preset.name, preset.permissions, preset.reserved, preset.protected,
		); err != nil {
			return "", err
		}
	}
	return superRoleID, nil
}

// LegacyAdminSummary describes a pre-M5 admin account discovered during preflight.
type LegacyAdminSummary struct {
	UserID string   `json:"userId"`
	Email  string   `json:"email"`
	Status string   `json:"status"`
	Roles  []string `json:"roles"`
}

// WildcardRoleSummary describes a role carrying app:*:<verb> grants and its effective resource coverage.
type WildcardRoleSummary struct {
	RoleID              string   `json:"roleId"`
	Code                string   `json:"code"`
	WildcardPermissions []string `json:"wildcardPermissions"`
	CoveredResources    []string `json:"coveredResources"`
	MemberCount         int      `json:"memberCount"`
}

// MigrationPreflightReport matches contracts/json-schema/migration-preflight-report.json.
type MigrationPreflightReport struct {
	SchemaVersion          string                `json:"schemaVersion"`
	WorkspaceID            string                `json:"workspaceId"`
	CheckedAt              string                `json:"checkedAt"`
	Status                 string                `json:"status"` // ready or blocked
	Mode                   string                `json:"mode"`   // fresh_bootstrap, legacy_upgrade, already_upgraded
	DesignatedSuperAdminID *string               `json:"designatedSuperAdminId"`
	ActiveSuperAdminCount  int                   `json:"activeSuperAdminCount"`
	LegacyAdmins           []LegacyAdminSummary  `json:"legacyAdmins"`
	WildcardRoles          []WildcardRoleSummary `json:"wildcardRoles"`
	BlockingReasons        []string              `json:"blockingReasons"`
	RemediationSteps       []string              `json:"remediationSteps"`
}

// PreflightM5 inspects a workspace without modifying data and reports whether M5 upgrade can proceed safely.
func PreflightM5(ctx context.Context, db *pgxpool.Pool, workspaceID, designatedSuperAdminID string) (MigrationPreflightReport, error) {
	if workspaceID == "" {
		workspaceID = workspace
	}
	designated := strings.TrimSpace(designatedSuperAdminID)
	var designatedPtr *string
	if designated != "" {
		designatedPtr = &designated
	}
	report := MigrationPreflightReport{
		SchemaVersion:          "1.0",
		WorkspaceID:            workspaceID,
		CheckedAt:              time.Now().UTC().Format(time.RFC3339),
		Status:                 "ready",
		DesignatedSuperAdminID: designatedPtr,
		LegacyAdmins:           []LegacyAdminSummary{},
		WildcardRoles:          []WildcardRoleSummary{},
		BlockingReasons:        []string{},
		RemediationSteps:       []string{},
	}

	var totalUsers int
	if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM forma_sys.sys_users WHERE workspace_id=$1`, workspaceID).Scan(&totalUsers); err != nil {
		return report, err
	}
	if err := db.QueryRow(ctx, `
		SELECT COUNT(DISTINCT u.id)
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur ON ur.workspace_id = u.workspace_id AND ur.user_id = u.id
		JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
		WHERE u.workspace_id=$1 AND r.code='super_admin' AND u.status='active'`,
		workspaceID,
	).Scan(&report.ActiveSuperAdminCount); err != nil {
		return report, err
	}

	// Discover published resources for wildcard coverage reporting.
	resources := []string{}
	rRows, err := db.Query(ctx, `SELECT resource FROM forma_sys.sys_schemas WHERE workspace_id=$1 ORDER BY resource`, workspaceID)
	if err != nil {
		return report, err
	}
	for rRows.Next() {
		var res string
		if err := rRows.Scan(&res); err != nil {
			rRows.Close()
			return report, err
		}
		resources = append(resources, res)
	}
	rRows.Close()
	if err := rRows.Err(); err != nil {
		return report, err
	}

	// Discover legacy admin accounts.
	aRows, err := db.Query(ctx, `
		SELECT u.id::text, u.email, u.status,
		       COALESCE(array_agg(DISTINCT r_all.code ORDER BY r_all.code), ARRAY[]::text[])
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur_adm ON ur_adm.workspace_id = u.workspace_id AND ur_adm.user_id = u.id
		JOIN forma_sys.sys_roles r_adm ON r_adm.workspace_id = ur_adm.workspace_id AND r_adm.id = ur_adm.role_id AND r_adm.code = 'admin'
		LEFT JOIN forma_sys.sys_user_roles ur_all ON ur_all.workspace_id = u.workspace_id AND ur_all.user_id = u.id
		LEFT JOIN forma_sys.sys_roles r_all ON r_all.workspace_id = ur_all.workspace_id AND r_all.id = ur_all.role_id
		WHERE u.workspace_id = $1
		GROUP BY u.id, u.email, u.status
		ORDER BY u.created_at, u.id`,
		workspaceID,
	)
	if err != nil {
		return report, err
	}
	for aRows.Next() {
		var item LegacyAdminSummary
		if err := aRows.Scan(&item.UserID, &item.Email, &item.Status, &item.Roles); err != nil {
			aRows.Close()
			return report, err
		}
		report.LegacyAdmins = append(report.LegacyAdmins, item)
	}
	aRows.Close()
	if err := aRows.Err(); err != nil {
		return report, err
	}

	// Discover wildcard roles.
	wRows, err := db.Query(ctx, `
		SELECT r.id::text, r.code, r.permissions,
		       (SELECT COUNT(*) FROM forma_sys.sys_user_roles ur WHERE ur.workspace_id = r.workspace_id AND ur.role_id = r.id)
		FROM forma_sys.sys_roles r
		WHERE r.workspace_id = $1
		ORDER BY r.code`,
		workspaceID,
	)
	if err != nil {
		return report, err
	}
	for wRows.Next() {
		var id, code string
		var perms []string
		var count int
		if err := wRows.Scan(&id, &code, &perms, &count); err != nil {
			wRows.Close()
			return report, err
		}
		var wilds []string
		for _, p := range perms {
			if strings.HasPrefix(p, "app:*:") {
				wilds = append(wilds, p)
			}
		}
		if len(wilds) > 0 {
			report.WildcardRoles = append(report.WildcardRoles, WildcardRoleSummary{
				RoleID:              id,
				Code:                code,
				WildcardPermissions: wilds,
				CoveredResources:    resources,
				MemberCount:         count,
			})
		}
	}
	wRows.Close()
	if err := wRows.Err(); err != nil {
		return report, err
	}

	if totalUsers == 0 {
		report.Mode = "fresh_bootstrap"
		report.RemediationSteps = append(report.RemediationSteps, "空库请运行 core-engine bootstrap-admin 初始化首名超级管理员。")
		return report, nil
	}
	if report.ActiveSuperAdminCount > 0 {
		report.Mode = "already_upgraded"
		return report, nil
	}

	report.Mode = "legacy_upgrade"
	if designated == "" {
		report.Status = "blocked"
		if len(report.LegacyAdmins) > 1 {
			report.BlockingReasons = append(report.BlockingReasons,
				fmt.Sprintf("MULTIPLE_LEGACY_ADMINS_WITHOUT_DESIGNATION: 检测到 %d 名存量管理员，禁止按创建时间猜测，请显式指定 FORMA_SUPER_ADMIN_ID。", len(report.LegacyAdmins)))
		} else {
			report.BlockingReasons = append(report.BlockingReasons,
				"MISSING_SUPER_ADMIN_DESIGNATION: 升级旧库必须显式指定一名已启用管理员 ID（FORMA_SUPER_ADMIN_ID）。")
		}
		report.RemediationSteps = append(report.RemediationSteps,
			"从 legacyAdmins 列表中选择 1 名 status=active 的管理员 UUID。",
			"设置 FORMA_SUPER_ADMIN_ID=<UUID> 后执行 core-engine upgrade-super-admin。")
		return report, nil
	}

	foundActive := false
	for _, adm := range report.LegacyAdmins {
		if strings.EqualFold(adm.UserID, designated) {
			if adm.Status != "active" {
				report.Status = "blocked"
				report.BlockingReasons = append(report.BlockingReasons, "DESIGNATED_ADMIN_DISABLED: 指定的管理员账号当前为停用状态。")
				report.RemediationSteps = append(report.RemediationSteps, "先启用该管理员或改选其他已启用管理员后再升级。")
				return report, nil
			}
			foundActive = true
			break
		}
	}
	if !foundActive {
		report.Status = "blocked"
		report.BlockingReasons = append(report.BlockingReasons, "DESIGNATED_ADMIN_NOT_FOUND: 指定的用户 ID 不存在或不具备旧版 admin 角色。")
		report.RemediationSteps = append(report.RemediationSteps, "核对 legacyAdmins 中的有效管理员 UUID 后重试。")
	}
	return report, nil
}

// UpgradeResult summarizes an explicit legacy workspace upgrade to M5 super_admin.
type UpgradeResult struct {
	DesignatedSuperAdminID string
	AlreadyUpgraded        bool
	ActiveSuperAdminCount  int
}

// UpgradeLegacyWorkspace explicitly promotes one designated active legacy admin to super_admin.
// Never guesses by creation order, never resets passwords, and never promotes unspecified admins.
func UpgradeLegacyWorkspace(ctx context.Context, db *pgxpool.Pool, workspaceID, designatedSuperAdminID string) (UpgradeResult, error) {
	if workspaceID == "" {
		workspaceID = workspace
	}
	designated := strings.TrimSpace(designatedSuperAdminID)
	e := event{
		actor:     "operator",
		service:   "cli",
		action:    "upgrade_super_admin",
		resource:  "sys_users",
		target:    designated,
		requestID: rand.Text(),
	}
	var res UpgradeResult
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := lockWorkspaceAuth(ctx, tx, workspaceID); err != nil {
			return err
		}
		if designated == "" {
			return status.Error(codes.FailedPrecondition, "explicit super_admin user id required for legacy upgrade")
		}
		// Validate designated user exists in workspace and is active.
		var userStatus string
		var hasAdmin, hasSuper bool
		err := tx.QueryRow(ctx, `
			SELECT u.status,
			       EXISTS(
			           SELECT 1 FROM forma_sys.sys_user_roles ur
			           JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
			           WHERE ur.workspace_id = u.workspace_id AND ur.user_id = u.id AND r.code = 'admin'
			       ),
			       EXISTS(
			           SELECT 1 FROM forma_sys.sys_user_roles ur
			           JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
			           WHERE ur.workspace_id = u.workspace_id AND ur.user_id = u.id AND r.code = 'super_admin'
			       )
			FROM forma_sys.sys_users u
			WHERE u.workspace_id = $1 AND u.id = $2::uuid
			FOR UPDATE`,
			workspaceID, designated,
		).Scan(&userStatus, &hasAdmin, &hasSuper)
		if errors.Is(err, pgx.ErrNoRows) {
			return status.Error(codes.NotFound, "designated user not found")
		}
		if err != nil {
			return status.Error(codes.InvalidArgument, "invalid designated super_admin user id")
		}
		if userStatus != "active" {
			return status.Error(codes.FailedPrecondition, "designated super_admin must be active")
		}
		if !hasAdmin && !hasSuper {
			return status.Error(codes.FailedPrecondition, "designated user must hold legacy admin or super_admin role")
		}

		// Ensure preset roles exist without touching existing custom roles or passwords.
		superRoleID, err := ensurePresetRoles(ctx, tx, workspaceID, slices.Clone(superAdminPermissions))
		if err != nil {
			return err
		}
		// Keep legacy admin compatible with model management without escalating it to super_admin.
		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_roles
			SET is_reserved = true,
			    is_protected = true,
			    permissions = CASE
			        WHEN 'sys:model:manage' = ANY(permissions) THEN permissions
			        ELSE array_append(permissions, 'sys:model:manage')
			    END,
			    updated_at = now()
			WHERE workspace_id = $1 AND code = 'admin'`,
			workspaceID,
		); err != nil {
			return err
		}

		if hasSuper {
			res.AlreadyUpgraded = true
		} else {
			// If another super_admin already exists, do not silently promote additional accounts through migration.
			activeCount, _, err := countActiveSuperAdmins(ctx, tx, workspaceID, nil)
			if err != nil {
				return err
			}
			if activeCount > 0 {
				return status.Error(codes.FailedPrecondition, "workspace already has an active super_admin; use privileged admin flow to add more")
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO forma_sys.sys_user_roles(workspace_id, user_id, role_id)
				VALUES ($1, $2::uuid, $3::uuid)
				ON CONFLICT (workspace_id, user_id, role_id) DO NOTHING`,
				workspaceID, designated, superRoleID,
			); err != nil {
				return err
			}
		}

		activeCount, _, err := countActiveSuperAdmins(ctx, tx, workspaceID, nil)
		if err != nil {
			return err
		}
		res.DesignatedSuperAdminID = designated
		res.ActiveSuperAdminCount = activeCount
		return e.record(ctx, tx, "OK")
	})
	if err != nil {
		code := status.Code(err).String()
		if code == codes.Unknown.String() {
			code = "FailedPrecondition"
		}
		_ = e.failure(ctx, db, code)
		return UpgradeResult{}, err
	}
	return res, nil
}

// RoleAssignment describes a single user's target role set inside a batch operation.
type RoleAssignment struct {
	UserID    string
	RoleCodes []string
}

// BatchSetUserRoles atomically updates multiple users' roles under the workspace auth lock.
// If any user is missing, any role is unknown, or the batch would leave zero active super_admin
// accounts, the entire batch rolls back with zero partial writes and records a failure audit.
func BatchSetUserRoles(ctx context.Context, db *pgxpool.Pool, workspaceID, actorID, serviceName, reqID string, items []RoleAssignment) error {
	if workspaceID == "" {
		workspaceID = workspace
	}
	if reqID == "" {
		reqID = rand.Text()
	}
	if actorID == "" {
		actorID = "operator"
	}
	if serviceName == "" {
		serviceName = "bff"
	}
	e := event{
		actor:     actorID,
		service:   serviceName,
		action:    "batch_set_user_roles",
		resource:  "sys_users",
		requestID: reqID,
	}
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := lockWorkspaceAuth(ctx, tx, workspaceID); err != nil {
			return err
		}
		totalActiveBefore, _, err := countActiveSuperAdmins(ctx, tx, workspaceID, nil)
		if err != nil {
			return err
		}
		for _, item := range items {
			if err := applyUserRolesTx(ctx, tx, workspaceID, item.UserID, item.RoleCodes); err != nil {
				return err
			}
		}
		if totalActiveBefore > 0 {
			afterActive, _, err := countActiveSuperAdmins(ctx, tx, workspaceID, nil)
			if err != nil {
				return err
			}
			if afterActive < 1 {
				return ErrLastSuperAdmin
			}
		}
		return e.record(ctx, tx, "OK")
	})
	if err != nil {
		code := status.Code(err).String()
		if code == codes.Unknown.String() {
			code = "FailedPrecondition"
		}
		_ = e.failure(ctx, db, code)
		return err
	}
	return nil
}

// SetUserStatusByID changes a user's active/disabled state under the workspace auth lock
// with last-super_admin anti-lockout protection and full audit logging.
func SetUserStatusByID(ctx context.Context, db *pgxpool.Pool, workspaceID, actorID, serviceName, reqID, targetUserID string, enabled bool) error {
	if workspaceID == "" {
		workspaceID = workspace
	}
	if reqID == "" {
		reqID = rand.Text()
	}
	state := "disabled"
	if enabled {
		state = "active"
	}
	e := event{
		actor:     actorID,
		service:   serviceName,
		action:    "set_account_" + state,
		resource:  "sys_users",
		target:    targetUserID,
		requestID: reqID,
	}
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := lockWorkspaceAuth(ctx, tx, workspaceID); err != nil {
			return err
		}
		if !enabled {
			totalActive, remainingActive, err := countActiveSuperAdmins(ctx, tx, workspaceID, []string{targetUserID})
			if err != nil {
				return err
			}
			if totalActive > 0 && remainingActive < 1 {
				return ErrLastSuperAdmin
			}
		}
		tag, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_users
			SET status = $1, version = version + 1, updated_at = now()
			WHERE workspace_id = $2 AND id = $3::uuid`,
			state, workspaceID, targetUserID,
		)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return status.Error(codes.NotFound, "user not found")
		}
		return e.record(ctx, tx, "OK")
	})
	if err != nil {
		code := status.Code(err).String()
		if code == codes.Unknown.String() {
			code = "FailedPrecondition"
		}
		_ = e.failure(ctx, db, code)
		return err
	}
	return nil
}
