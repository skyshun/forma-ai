package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type queryable interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

type batchSender interface {
	SendBatch(ctx context.Context, b *pgx.Batch) pgx.BatchResults
}

func scanFieldPolicyRows(frows pgx.Rows) ([]FieldPolicy, error) {
	defer frows.Close()
	var fields []FieldPolicy
	for frows.Next() {
		var fp FieldPolicy
		var mask string
		if err := frows.Scan(&fp.RoleID, &fp.Resource, &fp.FieldName, &fp.CanRead, &fp.CanWrite, &mask); err != nil {
			return nil, err
		}
		fp.MaskStrategy = MaskStrategy(mask)
		if !ValidMaskStrategy(fp.MaskStrategy) {
			fp.MaskStrategy = MaskFull
		}
		fields = append(fields, fp)
	}
	if err := frows.Err(); err != nil {
		return nil, err
	}
	return fields, nil
}

func scanRowPolicyRows(rrows pgx.Rows) ([]RowPolicy, error) {
	defer rrows.Close()
	var rows []RowPolicy
	for rrows.Next() {
		var rp RowPolicy
		var rawValues []byte
		if err := rrows.Scan(&rp.RoleID, &rp.Resource, &rp.FieldName, &rp.Operator, &rawValues); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(rawValues, &rp.Values); err != nil {
			return nil, err
		}
		rows = append(rows, rp)
	}
	if err := rrows.Err(); err != nil {
		return nil, err
	}
	return rows, nil
}

// loadPolicies loads active field and row policies for the caller's locked roles.
// When forShare is true (inside a transaction), policy rows are locked FOR SHARE
// so concurrent policy updates serialize cleanly with active requests.
func loadPolicies(ctx context.Context, q queryable, workspaceID string, roleIDs []string, forShare bool) ([]FieldPolicy, []RowPolicy, error) {
	if len(roleIDs) == 0 {
		return nil, nil, nil
	}
	lock := ""
	if forShare {
		lock = " FOR SHARE"
	}
	fieldSQL := `SELECT role_id::text, resource, field_name, can_read, can_write, mask_strategy
		FROM forma_sys.sys_field_policies
		WHERE workspace_id=$1 AND role_id = ANY($2::uuid[])
		ORDER BY resource, field_name, role_id` + lock
	rowSQL := `SELECT role_id::text, resource, field_name, operator, values_json
		FROM forma_sys.sys_row_policies
		WHERE workspace_id=$1 AND role_id = ANY($2::uuid[])
		ORDER BY resource, role_id, id` + lock

	// Pipeline both policy queries in a single Postgres round-trip when supported (pgxpool.Pool / pgx.Tx).
	if bs, ok := q.(batchSender); ok {
		var batch pgx.Batch
		batch.Queue(fieldSQL, workspaceID, roleIDs)
		batch.Queue(rowSQL, workspaceID, roleIDs)
		br := bs.SendBatch(ctx, &batch)
		defer br.Close()

		frows, err := br.Query()
		if err != nil {
			return nil, nil, err
		}
		fields, err := scanFieldPolicyRows(frows)
		if err != nil {
			return nil, nil, err
		}
		rrows, err := br.Query()
		if err != nil {
			return nil, nil, err
		}
		rows, err := scanRowPolicyRows(rrows)
		if err != nil {
			return nil, nil, err
		}
		if err := br.Close(); err != nil {
			return nil, nil, err
		}
		return fields, rows, nil
	}

	frows, err := q.Query(ctx, fieldSQL, workspaceID, roleIDs)
	if err != nil {
		return nil, nil, err
	}
	fields, err := scanFieldPolicyRows(frows)
	if err != nil {
		return nil, nil, err
	}

	rrows, err := q.Query(ctx, rowSQL, workspaceID, roleIDs)
	if err != nil {
		return nil, nil, err
	}
	rows, err := scanRowPolicyRows(rrows)
	if err != nil {
		return nil, nil, err
	}
	return fields, rows, nil
}

func applyUserRolesTx(ctx context.Context, tx pgx.Tx, workspaceID, userID string, roleCodes []string) error {
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM forma_sys.sys_users WHERE workspace_id=$1 AND id=$2::uuid FOR UPDATE
	)`, workspaceID, userID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return status.Error(codes.NotFound, "user not found")
	}
	uniqueCodes := slices.Clone(roleCodes)
	slices.Sort(uniqueCodes)
	uniqueCodes = slices.Compact(uniqueCodes)

	roleIDs := make([]string, 0, len(uniqueCodes))
	if len(uniqueCodes) > 0 {
		rows, err := tx.Query(ctx, `SELECT id::text FROM forma_sys.sys_roles
			WHERE workspace_id=$1 AND code = ANY($2::text[]) FOR SHARE`, workspaceID, uniqueCodes)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var rid string
			if err := rows.Scan(&rid); err != nil {
				return err
			}
			roleIDs = append(roleIDs, rid)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(roleIDs) != len(uniqueCodes) {
			return status.Error(codes.InvalidArgument, "unknown role code")
		}
	}

	if _, err := tx.Exec(ctx, `DELETE FROM forma_sys.sys_user_roles
		WHERE workspace_id=$1 AND user_id=$2::uuid`, workspaceID, userID); err != nil {
		return err
	}
	for _, rid := range roleIDs {
		if _, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_user_roles(workspace_id, user_id, role_id)
			VALUES($1, $2::uuid, $3::uuid)`, workspaceID, userID, rid); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_users
		SET auth_version = auth_version + 1, version = version + 1, updated_at = now()
		WHERE workspace_id=$1 AND id=$2::uuid`, workspaceID, userID); err != nil {
		return err
	}
	return nil
}

// SetUserRoles atomically replaces a user's workspace roles and bumps auth_version,
// immediately invalidating every previously issued human JWT and delegation token.
// Enforces the workspace last-super_admin anti-lockout invariant under advisory lock.
func SetUserRoles(ctx context.Context, db *pgxpool.Pool, workspaceID, userID string, roleCodes []string) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := lockWorkspaceAuth(ctx, tx, workspaceID); err != nil {
			return err
		}
		totalActiveBefore, _, err := countActiveSuperAdmins(ctx, tx, workspaceID, nil)
		if err != nil {
			return err
		}
		if err := applyUserRolesTx(ctx, tx, workspaceID, userID, roleCodes); err != nil {
			return err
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
		return nil
	})
}

// UpsertFieldPolicy creates or updates a field-level read/write/mask policy for a role.
func UpsertFieldPolicy(ctx context.Context, db *pgxpool.Pool, workspaceID, roleCode, resource, fieldName string, canRead, canWrite bool, mask MaskStrategy) error {
	if !validResource(resource) || !resourceName.MatchString(fieldName) || !ValidMaskStrategy(mask) {
		return status.Error(codes.InvalidArgument, "invalid field policy")
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var roleID string
		if err := tx.QueryRow(ctx, `SELECT id::text FROM forma_sys.sys_roles
			WHERE workspace_id=$1 AND code=$2 FOR SHARE`, workspaceID, roleCode).Scan(&roleID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_field_policies
			(workspace_id, role_id, resource, field_name, can_read, can_write, mask_strategy, updated_at)
			VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, now())
			ON CONFLICT (workspace_id, role_id, resource, field_name)
			DO UPDATE SET can_read=EXCLUDED.can_read, can_write=EXCLUDED.can_write,
			              mask_strategy=EXCLUDED.mask_strategy, updated_at=now()`,
			workspaceID, roleID, resource, fieldName, canRead, canWrite, string(mask))
		return err
	})
}

// UpsertRowPolicy inserts a row filter policy for a role on a resource.
func UpsertRowPolicy(ctx context.Context, db *pgxpool.Pool, workspaceID, roleCode, resource, fieldName, operator string, values []any) error {
	if !validResource(resource) || !resourceName.MatchString(fieldName) || len(values) == 0 {
		return status.Error(codes.InvalidArgument, "invalid row policy")
	}
	switch operator {
	case "eq", "neq":
		if len(values) != 1 {
			return status.Error(codes.InvalidArgument, "eq/neq requires exactly one value")
		}
	case "in":
	default:
		return status.Error(codes.InvalidArgument, fmt.Sprintf("unsupported operator %s", operator))
	}
	raw, err := json.Marshal(values)
	if err != nil {
		return status.Error(codes.InvalidArgument, "invalid values")
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var roleID string
		if err := tx.QueryRow(ctx, `SELECT id::text FROM forma_sys.sys_roles
			WHERE workspace_id=$1 AND code=$2 FOR SHARE`, workspaceID, roleCode).Scan(&roleID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_row_policies
			(workspace_id, role_id, resource, field_name, operator, values_json, updated_at)
			VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, now())`,
			workspaceID, roleID, resource, fieldName, operator, raw)
		return err
	})
}

// SetTwoPersonApproval enables or disables two-person approval for a workspace.
func SetTwoPersonApproval(ctx context.Context, db *pgxpool.Pool, workspaceID string, required bool) error {
	_, err := db.Exec(ctx, `INSERT INTO forma_sys.sys_workspace_policies
		(workspace_id, require_two_person_approval, updated_at)
		VALUES ($1, $2, now())
		ON CONFLICT (workspace_id)
		DO UPDATE SET require_two_person_approval=EXCLUDED.require_two_person_approval, updated_at=now()`,
		workspaceID, required)
	return err
}

// RequiresTwoPersonApproval reads the workspace's two-person approval setting inside tx (or db).
func RequiresTwoPersonApproval(ctx context.Context, tx pgx.Tx, workspaceID string) (bool, error) {
	var required bool
	err := tx.QueryRow(ctx, `SELECT require_two_person_approval
		FROM forma_sys.sys_workspace_policies WHERE workspace_id=$1 FOR SHARE`, workspaceID).Scan(&required)
	if err == pgx.ErrNoRows {
		return false, nil
	}
	return required, err
}
