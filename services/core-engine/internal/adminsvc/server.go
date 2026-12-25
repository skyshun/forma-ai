package adminsvc

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var (
	uuidPattern     = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
	roleCodePattern = regexp.MustCompile("^[a-z][a-z0-9_-]{1,48}$")

	errInvalid    = status.Error(codes.InvalidArgument, "invalid admin request")
	errDenied     = status.Error(codes.PermissionDenied, "permission denied")
	errNotFound   = status.Error(codes.NotFound, "resource not found")
	errConflict   = status.Error(codes.Aborted, "resource version conflict; refresh and retry")
	errExists        = status.Error(codes.AlreadyExists, "resource already exists")
	errReauthFail    = status.Error(codes.PermissionDenied, "valid one-time re-authentication token required")
	errWritesFrozen  = status.Error(codes.Unavailable, "admin writes are temporarily disabled for maintenance")
)

func adminWritesDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("FORMA_ADMIN_WRITES_DISABLED"))) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

var protectedPermPrefixes = []string{
	"sys:super_admin:",
	"sys:user:",
	"sys:role:",
	"sys:policy:",
	"sys:audit:",
	"sys:model:",
}

type Server struct {
	pb.UnimplementedAdminServiceServer
	db  *pgxpool.Pool
	now func() time.Time
}

func New(db *pgxpool.Pool) *Server {
	return &Server{
		db:  db,
		now: func() time.Time { return time.Now().UTC() },
	}
}

func isSuperAdmin(p gateway.Principal) bool {
	return slices.Contains(p.Roles, "super_admin") && p.Allows("sys:super_admin:manage")
}

func isProtectedPermission(code string) bool {
	for _, prefix := range protectedPermPrefixes {
		if strings.HasPrefix(code, prefix) {
			return true
		}
	}
	return false
}

func hasControlChars(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateDisplayName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" || len([]rune(name)) > 80 || hasControlChars(name) {
		return "", errInvalid
	}
	return name, nil
}

func validatePassword(raw string) ([]byte, error) {
	pw := []byte(raw)
	if len(pw) < 12 || len(pw) > 72 || strings.TrimSpace(raw) == "" {
		return nil, status.Error(codes.InvalidArgument, "password must be 12 to 72 bytes")
	}
	return pw, nil
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func lockWorkspaceAuthTx(ctx context.Context, tx pgx.Tx, workspaceID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('forma:auth:' || $1::text, 0))`, workspaceID)
	return err
}

func (s *Server) run(ctx context.Context, req any, writeLock bool, fn func(tx pgx.Tx, p gateway.Principal) error) error {
	p, ok := gateway.FromContext(ctx)
	if !ok || !p.MayAccessAdmin(req) {
		return errDenied
	}
	if writeLock && adminWritesDisabled() {
		return errWritesFrozen
	}
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if writeLock {
			if err := lockWorkspaceAuthTx(ctx, tx, p.WorkspaceID); err != nil {
				return err
			}
		}
		locked, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if !locked.MayAccessAdmin(req) {
			return errDenied
		}
		return fn(tx, locked)
	})
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return errNotFound
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return errExists
	}
	if _, ok := status.FromError(err); ok {
		return err
	}
	return status.Error(codes.Unavailable, "admin service unavailable")
}

func writeAdminAudit(ctx context.Context, tx pgx.Tx, p gateway.Principal, action, resource, targetID string, extra map[string]any) error {
	gateway.MutationTarget(ctx, resource, targetID)
	meta := map[string]any{
		"service": p.Service,
		"result":  "OK",
	}
	for k, v := range extra {
		meta[k] = v
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	reqID := gateway.RequestID(ctx)
	if reqID == "" {
		reqID = rand.Text()
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO forma_sys.sys_audit_logs
		    (workspace_id, actor_id, action, resource, target_id, request_id, metadata)
		VALUES ($1, $2, $3, $4, nullif($5::text, ''), $6, $7::jsonb)`,
		p.WorkspaceID, p.UserID, action, resource, targetID, reqID, string(raw),
	)
	return err
}

// isProtectedUserTx returns true if targetUserID holds a reserved/protected role or any platform admin permission.
func isProtectedUserTx(ctx context.Context, tx pgx.Tx, workspaceID, targetUserID string) (bool, error) {
	var protected bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1
			FROM forma_sys.sys_user_roles ur
			JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
			WHERE ur.workspace_id = $1 AND ur.user_id = $2::uuid
			  AND (
			      r.is_reserved OR r.is_protected OR r.code IN ('super_admin', 'admin')
			      OR EXISTS (
			          SELECT 1 FROM unnest(r.permissions) AS perm
			          WHERE perm LIKE 'sys:super_admin:%'
			             OR perm LIKE 'sys:user:%'
			             OR perm LIKE 'sys:role:%'
			             OR perm LIKE 'sys:policy:%'
			             OR perm LIKE 'sys:audit:%'
			             OR perm LIKE 'sys:model:%'
			      )
			  )
		)`, workspaceID, targetUserID).Scan(&protected)
	return protected, err
}

// callerMayDelegatePermissions ensures ordinary admins can only grant non-protected permissions they themselves hold.
func callerMayDelegatePermissions(actor gateway.Principal, perms []string) error {
	super := isSuperAdmin(actor)
	for _, perm := range perms {
		if !gateway.IsAssignableCustomPermission(perm) {
			return errDenied
		}
		if super {
			continue
		}
		if isProtectedPermission(perm) {
			return errDenied
		}
		if !actor.Allows(perm) && !slices.Contains(actor.Permissions, perm) {
			return errDenied
		}
	}
	return nil
}

func countActiveSuperAdminsTx(ctx context.Context, tx pgx.Tx, workspaceID string, excludeUserID string) (total int, remaining int, err error) {
	if err = tx.QueryRow(ctx, `
		SELECT COUNT(DISTINCT u.id)
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur ON ur.workspace_id = u.workspace_id AND ur.user_id = u.id
		JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
		WHERE u.workspace_id = $1 AND r.code = 'super_admin' AND u.status = 'active'`,
		workspaceID,
	).Scan(&total); err != nil {
		return 0, 0, err
	}
	if excludeUserID == "" {
		return total, total, nil
	}
	if err = tx.QueryRow(ctx, `
		SELECT COUNT(DISTINCT u.id)
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur ON ur.workspace_id = u.workspace_id AND ur.user_id = u.id
		JOIN forma_sys.sys_roles r ON r.workspace_id = ur.workspace_id AND r.id = ur.role_id
		WHERE u.workspace_id = $1 AND r.code = 'super_admin' AND u.status = 'active'
		  AND u.id <> $2::uuid`,
		workspaceID, excludeUserID,
	).Scan(&remaining); err != nil {
		return 0, 0, err
	}
	return total, remaining, nil
}

// VerifyReauth verifies the operator's current password and issues a one-time short-lived
// confirmation token bound strictly to (actor, action, targetUserId, expectedVersion).
func (s *Server) VerifyReauth(ctx context.Context, r *pb.VerifyReauthRequest) (*pb.VerifyReauthResponse, error) {
	switch r.Action {
	case "change_privileged_role", "disable_protected_user", "reset_protected_password":
	default:
		return nil, errInvalid
	}
	if r.Password == "" || len(r.Password) > 1024 || !uuidPattern.MatchString(r.TargetUserId) || r.ExpectedVersion < 1 {
		return nil, errInvalid
	}
	resp := new(pb.VerifyReauthResponse)
	err := s.run(ctx, r, true, func(tx pgx.Tx, p gateway.Principal) error {
		var hash string
		if err := tx.QueryRow(ctx, `
			SELECT password_hash FROM forma_sys.sys_users
			WHERE workspace_id = $1 AND id = $2::uuid AND status = 'active'`,
			p.WorkspaceID, p.UserID,
		).Scan(&hash); err != nil {
			return errDenied
		}
		if bcrypt.CompareHashAndPassword([]byte(hash), []byte(r.Password)) != nil {
			return status.Error(codes.Unauthenticated, "operator password verification failed")
		}
		rawBytes := make([]byte, 32)
		if _, err := rand.Read(rawBytes); err != nil {
			return err
		}
		token := hex.EncodeToString(rawBytes)
		now := s.now()
		expires := now.Add(5 * time.Minute)
		if _, err := tx.Exec(ctx, `DELETE FROM forma_sys.sys_reauth_tokens WHERE workspace_id=$1 AND expires_at < $2`, p.WorkspaceID, now); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO forma_sys.sys_reauth_tokens
			    (workspace_id, token_hash, actor_id, action, target_user_id, expected_version, expires_at)
			VALUES ($1, $2, $3::uuid, $4, $5::uuid, $6, $7)`,
			p.WorkspaceID, hashToken(token), p.UserID, r.Action, r.TargetUserId, r.ExpectedVersion, expires,
		); err != nil {
			return err
		}
		resp.ReauthToken = token
		resp.ExpiresAt = expires.Format(time.RFC3339)
		return writeAdminAudit(ctx, tx, p, "admin_reauth_verified", "sys_users", r.TargetUserId, map[string]any{
			"reauthAction":    r.Action,
			"expectedVersion": r.ExpectedVersion,
		})
	})
	return resp, err
}

func (s *Server) consumeReauthToken(ctx context.Context, tx pgx.Tx, p gateway.Principal, token, action, targetUserID string, expectedVersion int32) error {
	if len(token) < 16 || len(token) > 256 {
		return errReauthFail
	}
	tag, err := tx.Exec(ctx, `
		UPDATE forma_sys.sys_reauth_tokens
		SET consumed_at = $1
		WHERE workspace_id = $2
		  AND token_hash = $3
		  AND actor_id = $4::uuid
		  AND action = $5
		  AND target_user_id = $6::uuid
		  AND expected_version = $7
		  AND consumed_at IS NULL
		  AND expires_at > $1`,
		s.now(), p.WorkspaceID, hashToken(token), p.UserID, action, targetUserID, expectedVersion,
	)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errReauthFail
	}
	return nil
}
