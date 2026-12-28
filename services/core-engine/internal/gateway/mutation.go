package gateway

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

type auditKey struct{}

// RequestID returns the validated or server-generated identifier used for audit.
func RequestID(ctx context.Context) string {
	if e, ok := ctx.Value(auditKey{}).(*event); ok {
		return e.requestID
	}
	return ""
}

// MutationTarget also attaches a verified identifier to a subsequent failure audit.
func MutationTarget(ctx context.Context, resource, id string) {
	if e, ok := ctx.Value(auditKey{}).(*event); ok {
		e.resource, e.target = resource, id
	}
}

// AuditRecord stores only the verified record ID, never the payload or filters.
func AuditRecord(ctx context.Context, tx pgx.Tx, resource, id string) error {
	e, ok := ctx.Value(auditKey{}).(*event)
	if !ok {
		return unauthenticated
	}
	MutationTarget(ctx, resource, id)
	if err := e.record(ctx, tx, "OK"); err != nil {
		return err
	}
	e.transactional = true
	return nil
}

// LockGrants refreshes the complete set of table, field, and row grants after
// waiting for the schema lock. Role and policy changes then wait for this request.
func (p Principal) LockGrants(ctx context.Context, tx pgx.Tx) (Principal, error) {
	rows, err := tx.Query(ctx, `SELECT r.id::text,r.code,r.permissions FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles m ON (u.workspace_id,u.id)=(m.workspace_id,m.user_id)
		JOIN forma_sys.sys_roles r ON (m.workspace_id,m.role_id)=(r.workspace_id,r.id)
		WHERE u.workspace_id=$1 AND u.id=$2 AND u.status='active' AND u.auth_version=$3
		ORDER BY r.id FOR SHARE OF u,m,r`, p.WorkspaceID, p.UserID, p.version)
	if err != nil {
		return Principal{}, err
	}
	defer rows.Close()
	p.Roles = nil
	p.Permissions = nil
	p.RoleGrants = nil
	p.FieldPolicies = nil
	p.RowPolicies = nil
	var roleIDs []string
	for rows.Next() {
		var roleID, role string
		var grants []string
		if err = rows.Scan(&roleID, &role, &grants); err != nil {
			return Principal{}, err
		}
		roleIDs = append(roleIDs, roleID)
		p.Roles = append(p.Roles, role)
		valid := make([]string, 0, len(grants))
		for _, g := range grants {
			if validGrant(g) {
				valid = append(valid, g)
				p.Permissions = append(p.Permissions, g)
			}
		}
		p.RoleGrants = append(p.RoleGrants, RoleGrant{ID: roleID, Code: role, Permissions: valid})
	}
	if err = rows.Err(); err != nil {
		return Principal{}, err
	}
	if len(p.Permissions) == 0 || !time.Now().Before(p.expires) {
		return Principal{}, denied
	}
	fields, rowPolicies, err := loadPolicies(ctx, tx, p.WorkspaceID, roleIDs, true)
	if err != nil {
		return Principal{}, err
	}
	p.FieldPolicies = fields
	p.RowPolicies = rowPolicies
	return p, nil
}

// AuditModel deliberately excludes all operator-supplied strings except the verified UUID.
func AuditModel(ctx context.Context, tx pgx.Tx, id string, version int32, success bool) error {
	e, ok := ctx.Value(auditKey{}).(*event)
	if !ok {
		return unauthenticated
	}
	MutationTarget(ctx, "ai_model", id)
	result := "OK"
	if !success {
		result = "ConnectionFailed"
	}
	_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_audit_logs
		(workspace_id,actor_id,action,resource,request_id,target_id,metadata)
		VALUES ($1,$2,$3,$4,$5,nullif($6::text,''),jsonb_build_object('service',$7::text,
			'result',$8::text,'version',$9::integer))`,
		workspace, e.actor, e.action, e.resource, e.requestID, id, e.service, result, version)
	e.transactional = err == nil
	return err
}

// AuditModelPolicy records human-admin model routing policy mutations without secrets or free-text.
func AuditModelPolicy(ctx context.Context, tx pgx.Tx, mode string, allowCrossProvider bool, version int32) error {
	e, ok := ctx.Value(auditKey{}).(*event)
	if !ok {
		return unauthenticated
	}
	MutationTarget(ctx, "ai_model_policy", "")
	_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_audit_logs
		(workspace_id,actor_id,action,resource,request_id,target_id,metadata)
		VALUES ($1,$2,$3,$4,$5,NULL,jsonb_build_object('service',$6::text,
			'result','OK','mode',$7::text,'allowCrossProvider',$8::boolean,'version',$9::integer))`,
		workspace, e.actor, e.action, e.resource, e.requestID, e.service, mode, allowCrossProvider, version)
	e.transactional = err == nil
	return err
}

// AuditMutation must be the last write in the transaction. Unary records any
// rollback or commit error separately and skips the duplicate success event.
func AuditMutation(ctx context.Context, tx pgx.Tx, resource, id, digest string, revision int32) error {
	e, ok := ctx.Value(auditKey{}).(*event)
	if !ok {
		return unauthenticated
	}
	MutationTarget(ctx, resource, id)
	_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_audit_logs
		(workspace_id,actor_id,action,resource,request_id,target_id,metadata)
		VALUES ($1,$2,$3,$4,$5,$6,jsonb_build_object('service',$7::text,'result','OK',
		    'planHash',$8::text,'revision',$9::integer))`,
		workspace, e.actor, e.action, resource, e.requestID, id, e.service, digest, revision)
	e.transactional = err == nil
	return err
}

// Recheck locks the account, membership and actual granting role through commit.
// A token may have expired or lost its grant while waiting for a resource lock.
func (p Principal) Recheck(ctx context.Context, tx pgx.Tx, permission string) error {
	if !p.Allows(permission) {
		return denied
	}
	var active bool
	err := tx.QueryRow(ctx, `SELECT true FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles m ON (u.workspace_id,u.id)=(m.workspace_id,m.user_id)
		JOIN forma_sys.sys_roles r ON (m.workspace_id,m.role_id)=(r.workspace_id,r.id)
		WHERE u.workspace_id=$1 AND u.id=$2 AND u.status='active' AND u.auth_version=$3
		  AND $4=ANY(r.permissions) ORDER BY r.id LIMIT 1 FOR SHARE OF u,m,r`,
		p.WorkspaceID, p.UserID, p.version, permission).Scan(&active)
	if err == pgx.ErrNoRows || !time.Now().Before(p.expires) {
		return denied
	}
	return err
}
