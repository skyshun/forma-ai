package gateway

import (
	"context"
	"crypto/rand"
	"errors"
	"net/mail"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
)

type event struct {
	actor, service, action, resource, requestID, target string
	transactional                                       bool
}
type writer interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

func (e event) record(ctx context.Context, w writer, result string) error {
	_, err := w.Exec(ctx, `INSERT INTO forma_sys.sys_audit_logs
 (workspace_id,actor_id,action,resource,request_id,metadata,target_id)
 VALUES ($1,$2,$3,$4,$5,jsonb_build_object('service',$6::text,'result',$7::text),nullif($8::text,''))`,
		workspace, e.actor, e.action, e.resource, e.requestID, e.service, result, e.target)
	return err
}

func (e event) failure(ctx context.Context, db *pgxpool.Pool, code string) error {
	auditCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	return e.record(auditCtx, db, code)
}

func normalizeEmail(raw string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(raw))
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email || len(email) > 254 {
		return "", errors.New("invalid email")
	}
	return email, nil
}

// Bootstrap is a local, one-time operation for a fresh empty workspace.
// Initializes the first active super_admin account and default preset roles.
// Never promotes an existing user, resets passwords, or reuses an already initialized workspace.
func Bootstrap(ctx context.Context, db *pgxpool.Pool, raw string, password []byte, fieldKeys ...string) error {
	permissions := slices.Clone(superAdminPermissions)
	for _, key := range fieldKeys {
		if !fieldKey.MatchString(key) || len(key) > 128 {
			return errors.New("invalid bootstrap field key")
		}
		permissions = append(permissions, "field:"+key+":read", "field:"+key+":write")
	}
	email, err := normalizeEmail(raw)
	if err != nil {
		return err
	}
	if len(password) < 12 || len(password) > 72 || strings.TrimSpace(string(password)) == "" {
		return errors.New("admin password must be 12 to 72 bytes")
	}
	hash, err := bcrypt.GenerateFromPassword(password, bcrypt.DefaultCost)
	if err != nil {
		return errors.New("password hashing failed")
	}
	e := event{actor: "operator", service: "cli", action: "bootstrap_admin", resource: "sys_users", requestID: rand.Text()}
	err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := lockWorkspaceAuth(ctx, tx, workspace); err != nil {
			return err
		}
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM forma_sys.sys_users WHERE workspace_id=$1)
    OR EXISTS(SELECT FROM forma_sys.sys_roles WHERE workspace_id=$1 AND code IN ('super_admin','admin'))`, workspace).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return errors.New("workspace is already initialized")
		}
		var userID string
		if err := tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
   VALUES($1,$2,$3,'Administrator') RETURNING id::text`, workspace, email, string(hash)).Scan(&userID); err != nil {
			return err
		}
		roleID, err := ensurePresetRoles(ctx, tx, workspace, permissions)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id) VALUES($1,$2,$3)`, workspace, userID, roleID); err != nil {
			return err
		}
		e.target = userID
		return e.record(ctx, tx, "OK")
	})
	if err != nil {
		_ = e.failure(ctx, db, "FailedPrecondition")
		return errors.New("bootstrap failed: check migrations and ensure default workspace has no users or reserved admin roles")
	}
	return nil
}

// SetEnabled is operator-only. Uses the same workspace auth lock and last-super_admin
// anti-lockout guard as Web management endpoints; the DB trigger revokes old sessions.
func SetEnabled(ctx context.Context, db *pgxpool.Pool, raw string, enabled bool) error {
	email, err := normalizeEmail(raw)
	if err != nil {
		return err
	}
	state := "disabled"
	if enabled {
		state = "active"
	}
	e := event{actor: "operator", service: "cli", action: "set_account_" + state, resource: "sys_users", requestID: rand.Text()}
	err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := lockWorkspaceAuth(ctx, tx, workspace); err != nil {
			return err
		}
		var targetID string
		if err := tx.QueryRow(ctx, `SELECT id::text FROM forma_sys.sys_users WHERE workspace_id=$1 AND lower(email)=$2 FOR UPDATE`, workspace, email).Scan(&targetID); err != nil {
			return err
		}
		e.target = targetID
		if !enabled {
			totalActive, remainingActive, err := countActiveSuperAdmins(ctx, tx, workspace, []string{targetID})
			if err != nil {
				return err
			}
			if totalActive > 0 && remainingActive < 1 {
				return ErrLastSuperAdmin
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_users SET status=$1, version=version+1, updated_at=now() WHERE workspace_id=$2 AND id=$3::uuid`, state, workspace, targetID); err != nil {
			return err
		}
		return e.record(ctx, tx, "OK")
	})
	if err != nil {
		_ = e.failure(ctx, db, "FailedPrecondition")
		if errors.Is(err, ErrLastSuperAdmin) {
			return ErrLastSuperAdmin
		}
		return errors.New("account state change failed")
	}
	return nil
}

// Authenticate verifies a signed service token and loads the caller's live roles and policies.
func (s *Server) Authenticate(ctx context.Context, service, raw string) (Principal, error) {
	return s.principal(ctx, service, raw)
}

func (s *Server) principal(ctx context.Context, service, raw string) (Principal, error) {
	c, err := s.cfg.verify(raw, service)
	if err != nil {
		return Principal{}, err
	}
	p := Principal{
		UserID:                c.Subject,
		WorkspaceID:           c.Workspace,
		Service:               service,
		Scope:                 c.Scope,
		version:               c.Version,
		expires:               c.ExpiresAt.Time,
		legacyResolveDisabled: s.cfg.legacyResolveDisabled,
	}
	if isAIService(service) && c.Scope == "export" {
		p.Export = &ExportBinding{Resource: c.Resource, ActionID: c.ActionID, Revision: c.Revision, Filter: c.Filter}
	}
	// Pipeline user/role grants + field policies + row policies in a single PG round-trip
	// so every RPC observes live grants with zero caching and half the DB RTTs.
	var batch pgx.Batch
	batch.Queue(`SELECT coalesce(r.id::text,''),coalesce(r.code,''),coalesce(r.permissions,ARRAY[]::text[])
 FROM forma_sys.sys_users u
 LEFT JOIN forma_sys.sys_user_roles m ON (u.workspace_id,u.id)=(m.workspace_id,m.user_id)
 LEFT JOIN forma_sys.sys_roles r ON (m.workspace_id,m.role_id)=(r.workspace_id,r.id)
 WHERE u.workspace_id=$1 AND u.id=$2 AND u.status='active' AND u.auth_version=$3 ORDER BY r.code`, workspace, c.Subject, c.Version)
	batch.Queue(`SELECT fp.role_id::text, fp.resource, fp.field_name, fp.can_read, fp.can_write, fp.mask_strategy
 FROM forma_sys.sys_field_policies fp
 JOIN forma_sys.sys_user_roles m ON (m.workspace_id, m.role_id) = (fp.workspace_id, fp.role_id)
 JOIN forma_sys.sys_users u ON (u.workspace_id, u.id) = (m.workspace_id, m.user_id)
 WHERE u.workspace_id=$1 AND u.id=$2 AND u.status='active' AND u.auth_version=$3
 ORDER BY fp.resource, fp.field_name, fp.role_id`, workspace, c.Subject, c.Version)
	batch.Queue(`SELECT rp.role_id::text, rp.resource, rp.field_name, rp.operator, rp.values_json
 FROM forma_sys.sys_row_policies rp
 JOIN forma_sys.sys_user_roles m ON (m.workspace_id, m.role_id) = (rp.workspace_id, rp.role_id)
 JOIN forma_sys.sys_users u ON (u.workspace_id, u.id) = (m.workspace_id, m.user_id)
 WHERE u.workspace_id=$1 AND u.id=$2 AND u.status='active' AND u.auth_version=$3
 ORDER BY rp.resource, rp.role_id, rp.id`, workspace, c.Subject, c.Version)

	br := s.db.SendBatch(ctx, &batch)
	defer br.Close()

	rows, err := br.Query()
	if err != nil {
		return Principal{}, unavailable
	}
	found := false
	for rows.Next() {
		var roleID, role string
		var grants []string
		if err := rows.Scan(&roleID, &role, &grants); err != nil {
			rows.Close()
			return Principal{}, unavailable
		}
		found = true
		if role != "" {
			p.Roles = append(p.Roles, role)
			valid := make([]string, 0, len(grants))
			for _, grant := range grants {
				if validGrant(grant) {
					valid = append(valid, grant)
					p.Permissions = append(p.Permissions, grant)
				}
			}
			p.RoleGrants = append(p.RoleGrants, RoleGrant{ID: roleID, Code: role, Permissions: valid})
		} else {
			for _, grant := range grants {
				if validGrant(grant) {
					p.Permissions = append(p.Permissions, grant)
				}
			}
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return Principal{}, unavailable
	}
	rows.Close()
	if !found {
		return Principal{}, unauthenticated
	}

	frows, err := br.Query()
	if err != nil {
		return Principal{}, unavailable
	}
	fields, err := scanFieldPolicyRows(frows)
	if err != nil {
		return Principal{}, unavailable
	}
	rrows, err := br.Query()
	if err != nil {
		return Principal{}, unavailable
	}
	rowPolicies, err := scanRowPolicyRows(rrows)
	if err != nil {
		return Principal{}, unavailable
	}
	if err := br.Close(); err != nil {
		return Principal{}, unavailable
	}
	slices.Sort(p.Permissions)
	p.Permissions = slices.Compact(p.Permissions)
	p.FieldPolicies = fields
	p.RowPolicies = rowPolicies
	return p, nil
}
