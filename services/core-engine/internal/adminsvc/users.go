package adminsvc

import (
	"context"
	"fmt"
	"net/mail"
	"slices"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/bcrypt"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func normalizeUserEmail(raw string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(raw))
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email || len(email) > 254 {
		return "", status.Error(codes.InvalidArgument, "invalid email address")
	}
	return email, nil
}

func loadAdminUserTx(ctx context.Context, tx pgx.Tx, workspaceID, userID string) (*pb.AdminUser, error) {
	var u pb.AdminUser
	var createdAt time.Time
	if err := tx.QueryRow(ctx, `
		SELECT u.id::text, u.workspace_id, u.email, u.display_name, u.status,
		       u.auth_version, u.version, u.created_at,
		       COALESCE(array_agg(r.code ORDER BY r.code) FILTER (WHERE r.code IS NOT NULL), ARRAY[]::text[])
		FROM forma_sys.sys_users u
		LEFT JOIN forma_sys.sys_user_roles ur ON ur.workspace_id = u.workspace_id AND ur.user_id = u.id
		LEFT JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
		WHERE u.workspace_id = $1 AND u.id = $2::uuid
		GROUP BY u.id`,
		workspaceID, userID,
	).Scan(&u.Id, &u.WorkspaceId, &u.Email, &u.DisplayName, &u.Status, &u.AuthVersion, &u.Version, &createdAt, &u.Roles); err != nil {
		return nil, err
	}
	u.CreatedAt = createdAt.UTC().Format(time.RFC3339)
	protected, err := isProtectedUserTx(ctx, tx, workspaceID, userID)
	if err != nil {
		return nil, err
	}
	u.IsProtected = protected
	return &u, nil
}

func validateDelegatableRolesTx(ctx context.Context, tx pgx.Tx, actor gateway.Principal, roleCodes []string) ([]string, error) {
	unique := slices.Clone(roleCodes)
	slices.Sort(unique)
	unique = slices.Compact(unique)
	if len(unique) > 20 {
		return nil, errInvalid
	}
	roleIDs := make([]string, 0, len(unique))
	for _, code := range unique {
		if gateway.IsReservedRole(code) {
			return nil, errDenied
		}
		var roleID string
		var isReserved, isProtected bool
		var perms []string
		err := tx.QueryRow(ctx, `
			SELECT id::text, is_reserved, is_protected, permissions
			FROM forma_sys.sys_roles
			WHERE workspace_id = $1 AND code = $2
			FOR SHARE`,
			actor.WorkspaceID, code,
		).Scan(&roleID, &isReserved, &isProtected, &perms)
		if err != nil {
			if err == pgx.ErrNoRows {
				return nil, status.Error(codes.InvalidArgument, "unknown role code")
			}
			return nil, err
		}
		if isReserved || (!isSuperAdmin(actor) && isProtected) {
			return nil, errDenied
		}
		if err := callerMayDelegatePermissions(actor, perms); err != nil {
			return nil, err
		}
		roleIDs = append(roleIDs, roleID)
	}
	return roleIDs, nil
}

func (s *Server) ListUsers(ctx context.Context, r *pb.ListUsersRequest) (*pb.ListUsersResponse, error) {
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
	if r.Status != "" && r.Status != "active" && r.Status != "disabled" {
		return nil, errInvalid
	}
	if r.RoleCode != "" && !roleCodePattern.MatchString(r.RoleCode) {
		return nil, errInvalid
	}

	resp := new(pb.ListUsersResponse)
	err := s.run(ctx, r, false, func(tx pgx.Tx, p gateway.Principal) error {
		where := []string{"u.workspace_id = $1"}
		args := []any{p.WorkspaceID}
		if q := strings.TrimSpace(r.Query); q != "" {
			args = append(args, "%"+q+"%")
			idx := len(args)
			where = append(where, fmt.Sprintf("(u.email ILIKE $%d OR u.display_name ILIKE $%d)", idx, idx))
		}
		if r.Status != "" {
			args = append(args, r.Status)
			where = append(where, fmt.Sprintf("u.status = $%d", len(args)))
		}
		if r.RoleCode != "" {
			args = append(args, r.RoleCode)
			where = append(where, fmt.Sprintf(`EXISTS(
				SELECT 1 FROM forma_sys.sys_user_roles ur2
				JOIN forma_sys.sys_roles r2 ON r2.workspace_id = ur2.workspace_id AND r2.id = ur2.role_id
				WHERE ur2.workspace_id = u.workspace_id AND ur2.user_id = u.id AND r2.code = $%d
			)`, len(args)))
		}
		filterSQL := strings.Join(where, " AND ")

		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM forma_sys.sys_users u WHERE `+filterSQL, args...).Scan(&resp.Total); err != nil {
			return err
		}

		limitIdx := len(args) + 1
		offsetIdx := len(args) + 2
		args = append(args, pageSize, (page-1)*pageSize)

		rows, err := tx.Query(ctx, fmt.Sprintf(`
			SELECT u.id::text
			FROM forma_sys.sys_users u
			WHERE %s
			ORDER BY u.created_at DESC, u.id
			LIMIT $%d OFFSET $%d`, filterSQL, limitIdx, offsetIdx), args...)
		if err != nil {
			return err
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, id := range ids {
			user, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, id)
			if err != nil {
				return err
			}
			resp.Users = append(resp.Users, user)
		}
		return nil
	})
	return resp, err
}

func (s *Server) CreateUser(ctx context.Context, r *pb.CreateUserRequest) (*pb.CreateUserResponse, error) {
	email, err := normalizeUserEmail(r.Email)
	if err != nil {
		return nil, err
	}
	displayName, err := validateDisplayName(r.DisplayName)
	if err != nil {
		return nil, err
	}
	passwordBytes, err := validatePassword(r.Password)
	if err != nil {
		return nil, err
	}
	hash, err := bcrypt.GenerateFromPassword(passwordBytes, bcrypt.DefaultCost)
	if err != nil {
		return nil, status.Error(codes.Internal, "password hashing failed")
	}

	resp := new(pb.CreateUserResponse)
	err = s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		roleIDs, err := validateDelegatableRolesTx(ctx, tx, p, r.RoleCodes)
		if err != nil {
			return err
		}
		var userID string
		if err := tx.QueryRow(ctx, `
			INSERT INTO forma_sys.sys_users(workspace_id, email, password_hash, display_name, status)
			VALUES ($1, $2, $3, $4, 'active')
			RETURNING id::text`,
			p.WorkspaceID, email, string(hash), displayName,
		).Scan(&userID); err != nil {
			return err
		}
		for _, rid := range roleIDs {
			if _, err := tx.Exec(ctx, `
				INSERT INTO forma_sys.sys_user_roles(workspace_id, user_id, role_id)
				VALUES ($1, $2::uuid, $3::uuid)`,
				p.WorkspaceID, userID, rid,
			); err != nil {
				return err
			}
		}
		user, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, userID)
		if err != nil {
			return err
		}
		resp.User = user
		return writeAdminAudit(ctx, tx, p, "admin_user_created", "sys_users", userID, map[string]any{
			"roles":   user.Roles,
			"version": user.Version,
		})
	})
	return resp, err
}

func (s *Server) UpdateUserProfile(ctx context.Context, r *pb.UpdateUserProfileRequest) (*pb.UpdateUserProfileResponse, error) {
	if !uuidPattern.MatchString(r.UserId) || r.ExpectedVersion < 1 {
		return nil, errInvalid
	}
	displayName, err := validateDisplayName(r.DisplayName)
	if err != nil {
		return nil, err
	}
	resp := new(pb.UpdateUserProfileResponse)
	err = s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_users", r.UserId)
		var currentVersion int32
		if err := tx.QueryRow(ctx, `
			SELECT version FROM forma_sys.sys_users
			WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`,
			p.WorkspaceID, r.UserId,
		).Scan(&currentVersion); err != nil {
			return err
		}
		if !isSuperAdmin(p) {
			protected, err := isProtectedUserTx(ctx, tx, p.WorkspaceID, r.UserId)
			if err != nil {
				return err
			}
			if protected {
				return errDenied
			}
		}
		if currentVersion != r.ExpectedVersion {
			return errConflict
		}
		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_users
			SET display_name = $1, version = version + 1, updated_at = now()
			WHERE workspace_id = $2 AND id = $3::uuid`,
			displayName, p.WorkspaceID, r.UserId,
		); err != nil {
			return err
		}
		user, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		resp.User = user
		return writeAdminAudit(ctx, tx, p, "admin_user_profile_updated", "sys_users", r.UserId, map[string]any{
			"version": user.Version,
		})
	})
	return resp, err
}

func (s *Server) SetUserStatus(ctx context.Context, r *pb.SetUserStatusRequest) (*pb.SetUserStatusResponse, error) {
	if !uuidPattern.MatchString(r.UserId) || r.ExpectedVersion < 1 || (r.Status != "active" && r.Status != "disabled") {
		return nil, errInvalid
	}
	resp := new(pb.SetUserStatusResponse)
	err := s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_users", r.UserId)
		if r.UserId == p.UserID && r.Status == "disabled" {
			return errDenied
		}
		var currentStatus string
		var currentVersion int32
		if err := tx.QueryRow(ctx, `
			SELECT status, version FROM forma_sys.sys_users
			WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`,
			p.WorkspaceID, r.UserId,
		).Scan(&currentStatus, &currentVersion); err != nil {
			return err
		}
		protected, err := isProtectedUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		if protected {
			if !isSuperAdmin(p) {
				return errDenied
			}
			if r.Status == "disabled" {
				if err := s.consumeReauthToken(ctx, tx, p, r.ReauthToken, "disable_protected_user", r.UserId, r.ExpectedVersion); err != nil {
					return err
				}
			}
		}
		if currentVersion != r.ExpectedVersion {
			return errConflict
		}
		if r.Status == "disabled" {
			total, remaining, err := countActiveSuperAdminsTx(ctx, tx, p.WorkspaceID, r.UserId)
			if err != nil {
				return err
			}
			if total > 0 && remaining < 1 {
				return gateway.ErrLastSuperAdmin
			}
		}
		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_users
			SET status = $1, version = version + 1, updated_at = now()
			WHERE workspace_id = $2 AND id = $3::uuid`,
			r.Status, p.WorkspaceID, r.UserId,
		); err != nil {
			return err
		}
		user, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		resp.User = user
		return writeAdminAudit(ctx, tx, p, "admin_user_status_"+r.Status, "sys_users", r.UserId, map[string]any{
			"fromStatus": currentStatus,
			"toStatus":   r.Status,
			"version":    user.Version,
		})
	})
	return resp, err
}

func (s *Server) ResetUserPassword(ctx context.Context, r *pb.ResetUserPasswordRequest) (*pb.ResetUserPasswordResponse, error) {
	if !uuidPattern.MatchString(r.UserId) || r.ExpectedVersion < 1 {
		return nil, errInvalid
	}
	pwBytes, err := validatePassword(r.NewPassword)
	if err != nil {
		return nil, err
	}
	hash, err := bcrypt.GenerateFromPassword(pwBytes, bcrypt.DefaultCost)
	if err != nil {
		return nil, status.Error(codes.Internal, "password hashing failed")
	}
	resp := new(pb.ResetUserPasswordResponse)
	err = s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_users", r.UserId)
		var currentVersion int32
		if err := tx.QueryRow(ctx, `
			SELECT version FROM forma_sys.sys_users
			WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`,
			p.WorkspaceID, r.UserId,
		).Scan(&currentVersion); err != nil {
			return err
		}
		protected, err := isProtectedUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		if protected {
			if !isSuperAdmin(p) || r.UserId == p.UserID {
				return errDenied
			}
			if err := s.consumeReauthToken(ctx, tx, p, r.ReauthToken, "reset_protected_password", r.UserId, r.ExpectedVersion); err != nil {
				return err
			}
		}
		if currentVersion != r.ExpectedVersion {
			return errConflict
		}
		// DB trigger bump_auth_version increments auth_version on password_hash change, revoking all active sessions.
		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_users
			SET password_hash = $1, version = version + 1, updated_at = now()
			WHERE workspace_id = $2 AND id = $3::uuid`,
			string(hash), p.WorkspaceID, r.UserId,
		); err != nil {
			return err
		}
		user, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		resp.User = user
		return writeAdminAudit(ctx, tx, p, "admin_user_password_reset", "sys_users", r.UserId, map[string]any{
			"version":     user.Version,
			"authVersion": user.AuthVersion,
		})
	})
	return resp, err
}

func (s *Server) AssignUserRoles(ctx context.Context, r *pb.AssignUserRolesRequest) (*pb.AssignUserRolesResponse, error) {
	if !uuidPattern.MatchString(r.UserId) || r.ExpectedVersion < 1 {
		return nil, errInvalid
	}
	resp := new(pb.AssignUserRolesResponse)
	err := s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_users", r.UserId)
		if r.UserId == p.UserID {
			return errDenied
		}
		var currentVersion int32
		if err := tx.QueryRow(ctx, `
			SELECT version FROM forma_sys.sys_users
			WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`,
			p.WorkspaceID, r.UserId,
		).Scan(&currentVersion); err != nil {
			return err
		}
		protected, err := isProtectedUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		if protected && !isSuperAdmin(p) {
			return errDenied
		}
		if currentVersion != r.ExpectedVersion {
			return errConflict
		}

		// Snapshot previous roles for audit diff & preserve any reserved roles untouched by ordinary assignment.
		beforeUser, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		roleIDs, err := validateDelegatableRolesTx(ctx, tx, p, r.RoleCodes)
		if err != nil {
			return err
		}

		// Delete ONLY non-reserved role assignments; reserved roles (super_admin/admin) can only be modified via ChangePrivilegedRole.
		if _, err := tx.Exec(ctx, `
			DELETE FROM forma_sys.sys_user_roles ur
			USING forma_sys.sys_roles ro
			WHERE ur.workspace_id = $1 AND ur.user_id = $2::uuid
			  AND ro.workspace_id = ur.workspace_id AND ro.id = ur.role_id
			  AND NOT ro.is_reserved AND ro.code NOT IN ('super_admin', 'admin')`,
			p.WorkspaceID, r.UserId,
		); err != nil {
			return err
		}
		for _, rid := range roleIDs {
			if _, err := tx.Exec(ctx, `
				INSERT INTO forma_sys.sys_user_roles(workspace_id, user_id, role_id)
				VALUES ($1, $2::uuid, $3::uuid)
				ON CONFLICT DO NOTHING`,
				p.WorkspaceID, r.UserId, rid,
			); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_users
			SET auth_version = auth_version + 1, version = version + 1, updated_at = now()
			WHERE workspace_id = $1 AND id = $2::uuid`,
			p.WorkspaceID, r.UserId,
		); err != nil {
			return err
		}
		afterUser, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.UserId)
		if err != nil {
			return err
		}
		resp.User = afterUser
		return writeAdminAudit(ctx, tx, p, "admin_user_roles_assigned", "sys_users", r.UserId, map[string]any{
			"beforeRoles": beforeUser.Roles,
			"afterRoles":  afterUser.Roles,
			"version":     afterUser.Version,
		})
	})
	return resp, err
}

func (s *Server) ChangePrivilegedRole(ctx context.Context, r *pb.ChangePrivilegedRoleRequest) (*pb.ChangePrivilegedRoleResponse, error) {
	if !uuidPattern.MatchString(r.TargetUserId) || r.ExpectedVersion < 1 || !gateway.IsReservedRole(r.RoleCode) ||
		(r.Operation != "grant" && r.Operation != "revoke") || len(strings.TrimSpace(r.Reason)) < 2 || len(r.Reason) > 256 {
		return nil, errInvalid
	}
	resp := new(pb.ChangePrivilegedRoleResponse)
	err := s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		gateway.MutationTarget(ctx, "sys_users", r.TargetUserId)
		if !isSuperAdmin(p) || r.TargetUserId == p.UserID {
			return errDenied
		}
		var currentVersion int32
		if err := tx.QueryRow(ctx, `
			SELECT version FROM forma_sys.sys_users
			WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`,
			p.WorkspaceID, r.TargetUserId,
		).Scan(&currentVersion); err != nil {
			return err
		}
		if currentVersion != r.ExpectedVersion {
			return errConflict
		}
		if err := s.consumeReauthToken(ctx, tx, p, r.ReauthToken, "change_privileged_role", r.TargetUserId, r.ExpectedVersion); err != nil {
			return err
		}

		var roleID string
		if err := tx.QueryRow(ctx, `
			SELECT id::text FROM forma_sys.sys_roles
			WHERE workspace_id = $1 AND code = $2 FOR SHARE`,
			p.WorkspaceID, r.RoleCode,
		).Scan(&roleID); err != nil {
			return err
		}
		beforeUser, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.TargetUserId)
		if err != nil {
			return err
		}

		if r.Operation == "revoke" && r.RoleCode == "super_admin" {
			total, remaining, err := countActiveSuperAdminsTx(ctx, tx, p.WorkspaceID, r.TargetUserId)
			if err != nil {
				return err
			}
			if total > 0 && remaining < 1 {
				return gateway.ErrLastSuperAdmin
			}
		}

		if r.Operation == "grant" {
			if _, err := tx.Exec(ctx, `
				INSERT INTO forma_sys.sys_user_roles(workspace_id, user_id, role_id)
				VALUES ($1, $2::uuid, $3::uuid)
				ON CONFLICT DO NOTHING`,
				p.WorkspaceID, r.TargetUserId, roleID,
			); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(ctx, `
				DELETE FROM forma_sys.sys_user_roles
				WHERE workspace_id = $1 AND user_id = $2::uuid AND role_id = $3::uuid`,
				p.WorkspaceID, r.TargetUserId, roleID,
			); err != nil {
				return err
			}
		}

		if _, err := tx.Exec(ctx, `
			UPDATE forma_sys.sys_users
			SET auth_version = auth_version + 1, version = version + 1, updated_at = now()
			WHERE workspace_id = $1 AND id = $2::uuid`,
			p.WorkspaceID, r.TargetUserId,
		); err != nil {
			return err
		}
		afterUser, err := loadAdminUserTx(ctx, tx, p.WorkspaceID, r.TargetUserId)
		if err != nil {
			return err
		}
		resp.User = afterUser
		return writeAdminAudit(ctx, tx, p, "admin_privileged_role_"+r.Operation, "sys_users", r.TargetUserId, map[string]any{
			"roleCode":    r.RoleCode,
			"beforeRoles": beforeUser.Roles,
			"afterRoles":  afterUser.Roles,
			"reason":      strings.TrimSpace(r.Reason),
			"version":     afterUser.Version,
		})
	})
	return resp, err
}
