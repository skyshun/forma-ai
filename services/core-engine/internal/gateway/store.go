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

// Bootstrap is a local, one-time operation. Never promote an existing user or
// reuse an existing administrator role on a partially initialized database.
func Bootstrap(ctx context.Context, db *pgxpool.Pool, raw string, password []byte, fieldKeys ...string) error {
	permissions := slices.Clone(adminPermissions)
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
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('forma:bootstrap_admin',0))"); err != nil {
			return err
		}
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM forma_sys.sys_users WHERE workspace_id=$1)
    OR EXISTS(SELECT FROM forma_sys.sys_roles WHERE workspace_id=$1 AND code='admin')`, workspace).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return errors.New("workspace is already initialized")
		}
		var userID, roleID string
		if err := tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
   VALUES($1,$2,$3,'Administrator') RETURNING id::text`, workspace, email, string(hash)).Scan(&userID); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
   VALUES($1,'admin','Administrator',$2) RETURNING id::text`, workspace, permissions).Scan(&roleID); err != nil {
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
		return errors.New("bootstrap failed: check migrations and ensure default workspace has no users or admin role")
	}
	return nil
}

// SetEnabled is operator-only. The database trigger revokes old sessions on changes.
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
		if err := tx.QueryRow(ctx, `UPDATE forma_sys.sys_users SET status=$1 WHERE workspace_id=$2 AND lower(email)=$3 RETURNING id::text`, state, workspace, email).Scan(&e.target); err != nil {
			return err
		}
		return e.record(ctx, tx, "OK")
	})
	if err != nil {
		_ = e.failure(ctx, db, "FailedPrecondition")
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
	p := Principal{UserID: c.Subject, WorkspaceID: c.Workspace, Service: service, Scope: c.Scope, version: c.Version, expires: c.ExpiresAt.Time}
	if service == ai && c.Scope == "export" {
		p.Export = &ExportBinding{Resource: c.Resource, ActionID: c.ActionID, Revision: c.Revision, Filter: c.Filter}
	}
	// One statement observes account status and grants in the same PG snapshot.
	rows, err := s.db.Query(ctx, `SELECT coalesce(r.id::text,''),coalesce(r.code,''),coalesce(r.permissions,ARRAY[]::text[])
 FROM forma_sys.sys_users u
 LEFT JOIN forma_sys.sys_user_roles m ON (u.workspace_id,u.id)=(m.workspace_id,m.user_id)
 LEFT JOIN forma_sys.sys_roles r ON (m.workspace_id,m.role_id)=(r.workspace_id,r.id)
 WHERE u.workspace_id=$1 AND u.id=$2 AND u.status='active' AND u.auth_version=$3 ORDER BY r.code`, workspace, c.Subject, c.Version)
	if err != nil {
		return Principal{}, unavailable
	}
	defer rows.Close()
	found := false
	var roleIDs []string
	for rows.Next() {
		var roleID, role string
		var grants []string
		if err := rows.Scan(&roleID, &role, &grants); err != nil {
			return Principal{}, unavailable
		}
		found = true
		if roleID != "" {
			roleIDs = append(roleIDs, roleID)
		}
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
	if rows.Err() != nil {
		return Principal{}, unavailable
	}
	if !found {
		return Principal{}, unauthenticated
	}
	slices.Sort(p.Permissions)
	p.Permissions = slices.Compact(p.Permissions)
	fields, rowPolicies, err := loadPolicies(ctx, s.db, workspace, roleIDs, false)
	if err != nil {
		return Principal{}, unavailable
	}
	p.FieldPolicies = fields
	p.RowPolicies = rowPolicies
	return p, nil
}
