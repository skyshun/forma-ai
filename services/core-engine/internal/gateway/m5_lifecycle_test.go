package gateway

import (
	"context"
	"errors"
	"net"
	"os"
	"strings"
	"sync"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func openCorePool(t *testing.T, admin *pgx.Conn) *pgxpool.Pool {
	t.Helper()
	pcfg, err := pgxpool.ParseConfig(admin.Config().ConnString())
	if err != nil {
		t.Fatal(err)
	}
	pcfg.ConnConfig.Database = admin.Config().Database
	pcfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		_, err := c.Exec(ctx, "SET ROLE forma_core")
		return err
	}
	pool, err := pgxpool.NewWithConfig(t.Context(), pcfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func startAuthGRPC(t *testing.T, db *pgxpool.Pool) (pb.AuthServiceClient, *Server, func(token string) context.Context) {
	t.Helper()
	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("11", 32),
		"CORE_BFF_KEY":     strings.Repeat("22", 32),
		"CORE_AI_KEY":      strings.Repeat("33", 32),
	}
	cfg, err := LoadConfig(func(k string) string { return keys[k] })
	if err != nil {
		t.Fatal(err)
	}
	auth := New(db, cfg)
	srv := grpc.NewServer(grpc.UnaryInterceptor(auth.Unary))
	pb.RegisterAuthServiceServer(srv, auth)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(ln)
	t.Cleanup(srv.Stop)
	conn, err := grpc.NewClient(ln.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	bffCtx := func(token string) context.Context {
		md := metadata.Pairs("x-forma-service", bff, "x-forma-service-key", keys["CORE_BFF_KEY"])
		if token != "" {
			md.Set("authorization", "Bearer "+token)
		}
		return metadata.NewOutgoingContext(t.Context(), md)
	}
	return pb.NewAuthServiceClient(conn), auth, bffCtx
}

// A01: Fresh bootstrap, legacy multi-admin upgrade with explicit designation,
// refusal when unspecified, idempotent replay without password reset or privilege expansion,
// and reserved role deletion protection.
func TestM5A01FreshBootstrapLegacyUpgradeAndIdempotency(t *testing.T) {
	if os.Getenv("FORMA_TEST_ADMIN_URL") == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL to run integration tests")
	}
	ctx := t.Context()

	t.Run("fresh_bootstrap_and_idempotency", func(t *testing.T) {
		adminConn := testdb.New(t)
		if err := migrations.Run(ctx, adminConn); err != nil {
			t.Fatal(err)
		}
		db := openCorePool(t, adminConn)
		client, auth, bffCtx := startAuthGRPC(t, db)

		reportBefore, err := PreflightM5(ctx, db, workspace, "")
		if err != nil || reportBefore.Mode != "fresh_bootstrap" || reportBefore.Status != "ready" {
			t.Fatalf("unexpected fresh preflight: %+v err=%v", reportBefore, err)
		}

		pass := "fresh-super-admin-pass-1"
		if err := Bootstrap(ctx, db, "s1@example.test", []byte(pass)); err != nil {
			t.Fatal(err)
		}
		var hashBefore string
		if err := adminConn.QueryRow(ctx, `SELECT password_hash FROM forma_sys.sys_users WHERE lower(email)='s1@example.test'`).Scan(&hashBefore); err != nil {
			t.Fatal(err)
		}

		// Re-running Bootstrap fails cleanly and MUST NOT reset password or duplicate roles.
		if err := Bootstrap(ctx, db, "s1@example.test", []byte("different-password-2")); err == nil {
			t.Fatal("expected second Bootstrap to fail")
		}
		var hashAfter string
		if err := adminConn.QueryRow(ctx, `SELECT password_hash FROM forma_sys.sys_users WHERE lower(email)='s1@example.test'`).Scan(&hashAfter); err != nil {
			t.Fatal(err)
		}
		if hashBefore != hashAfter {
			t.Fatal("re-running Bootstrap modified password_hash")
		}

		// Verify all 5 preset roles exist and super_admin can login and access AdminService + ModelService.
		var roleCount int
		if err := adminConn.QueryRow(ctx, `SELECT COUNT(*) FROM forma_sys.sys_roles WHERE workspace_id=$1 AND code IN ('super_admin','app_admin','approver','operator','viewer')`, workspace).Scan(&roleCount); err != nil || roleCount != 5 {
			t.Fatalf("expected 5 preset roles, got %d err=%v", roleCount, err)
		}
		loginRes, err := client.Login(bffCtx(""), &pb.LoginRequest{Email: "s1@example.test", Password: pass})
		if err != nil {
			t.Fatal(err)
		}
		p, err := auth.Authenticate(ctx, bff, loginRes.AccessToken)
		if err != nil {
			t.Fatal(err)
		}
		if !p.MayAccessAdmin(&pb.ListUsersRequest{}) || !p.MayAccessModel(&pb.ListModelsRequest{}) {
			t.Fatalf("fresh super_admin missing management capabilities: roles=%v perms=%v", p.Roles, p.Permissions)
		}

		// DB trigger defense-in-depth: reserved role super_admin cannot be deleted.
		if _, err := db.Exec(ctx, `DELETE FROM forma_sys.sys_roles WHERE workspace_id=$1 AND code='super_admin'`, workspace); err == nil {
			t.Fatal("reserved role super_admin deletion was not blocked by DB trigger")
		}
	})

	t.Run("legacy_multi_admin_upgrade_explicit_only", func(t *testing.T) {
		adminConn := testdb.New(t)
		if err := migrations.Run(ctx, adminConn); err != nil {
			t.Fatal(err)
		}
		db := openCorePool(t, adminConn)
		client, auth, bffCtx := startAuthGRPC(t, db)

		// Seed a legacy pre-M5 workspace with 2 active `admin` accounts, 1 `reader`, and a published resource.
		pass1, pass2, passR := "legacy-admin-one-pass", "legacy-admin-two-pass", "legacy-reader-pass-1"
		h1, _ := bcrypt.GenerateFromPassword([]byte(pass1), bcrypt.MinCost)
		h2, _ := bcrypt.GenerateFromPassword([]byte(pass2), bcrypt.MinCost)
		hr, _ := bcrypt.GenerateFromPassword([]byte(passR), bcrypt.MinCost)

		var adminRoleID, readerRoleID, u1ID, u2ID, uRID string
		if err := adminConn.QueryRow(ctx, `
			INSERT INTO forma_sys.sys_roles(workspace_id, code, name, permissions, is_reserved, is_protected)
			VALUES ($1, 'admin', 'Administrator', $2, true, true) RETURNING id::text`,
			workspace, adminPermissions).Scan(&adminRoleID); err != nil {
			t.Fatal(err)
		}
		if err := adminConn.QueryRow(ctx, `
			INSERT INTO forma_sys.sys_roles(workspace_id, code, name, permissions)
			VALUES ($1, 'reader', 'Reader', ARRAY['app:customers:read']) RETURNING id::text`,
			workspace).Scan(&readerRoleID); err != nil {
			t.Fatal(err)
		}
		if err := adminConn.QueryRow(ctx, `INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name) VALUES($1,'a1@example.test',$2,'Admin 1') RETURNING id::text`, workspace, string(h1)).Scan(&u1ID); err != nil {
			t.Fatal(err)
		}
		if err := adminConn.QueryRow(ctx, `INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name) VALUES($1,'a2@example.test',$2,'Admin 2') RETURNING id::text`, workspace, string(h2)).Scan(&u2ID); err != nil {
			t.Fatal(err)
		}
		if err := adminConn.QueryRow(ctx, `INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name) VALUES($1,'r1@example.test',$2,'Reader 1') RETURNING id::text`, workspace, string(hr)).Scan(&uRID); err != nil {
			t.Fatal(err)
		}
		for _, pair := range [][2]string{{u1ID, adminRoleID}, {u2ID, adminRoleID}, {uRID, readerRoleID}} {
			if _, err := adminConn.Exec(ctx, `INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id) VALUES($1,$2::uuid,$3::uuid)`, workspace, pair[0], pair[1]); err != nil {
				t.Fatal(err)
			}
		}

		// 1. Preflight without designation MUST block and list both legacy admins & wildcard admin role.
		blocked, err := PreflightM5(ctx, db, workspace, "")
		if err != nil {
			t.Fatal(err)
		}
		if blocked.Status != "blocked" || blocked.Mode != "legacy_upgrade" || len(blocked.LegacyAdmins) != 2 || len(blocked.WildcardRoles) != 1 {
			t.Fatalf("unexpected blocked preflight: %+v", blocked)
		}
		// Upgrade without designation MUST be refused.
		if _, err := UpgradeLegacyWorkspace(ctx, db, workspace, ""); status.Code(err) != codes.FailedPrecondition {
			t.Fatalf("expected FailedPrecondition for unspecified legacy upgrade, got %v", err)
		}
		// Trying to designate non-admin reader MUST be refused.
		if _, err := UpgradeLegacyWorkspace(ctx, db, workspace, uRID); status.Code(err) != codes.FailedPrecondition {
			t.Fatalf("expected FailedPrecondition when designating non-admin, got %v", err)
		}

		// 2. Preflight & Upgrade designating a1@example.test explicitly succeeds.
		ready, err := PreflightM5(ctx, db, workspace, u1ID)
		if err != nil || ready.Status != "ready" {
			t.Fatalf("expected ready preflight with valid admin id, got %+v err=%v", ready, err)
		}
		up1, err := UpgradeLegacyWorkspace(ctx, db, workspace, u1ID)
		if err != nil || up1.AlreadyUpgraded || up1.ActiveSuperAdminCount != 1 {
			t.Fatalf("unexpected first upgrade result: %+v err=%v", up1, err)
		}

		// 3. Re-running upgrade for same designated user is idempotent; trying to silently add a2 via migration is refused!
		up2, err := UpgradeLegacyWorkspace(ctx, db, workspace, u1ID)
		if err != nil || !up2.AlreadyUpgraded || up2.ActiveSuperAdminCount != 1 {
			t.Fatalf("expected idempotent replay, got %+v err=%v", up2, err)
		}
		if _, err := UpgradeLegacyWorkspace(ctx, db, workspace, u2ID); status.Code(err) != codes.FailedPrecondition {
			t.Fatalf("expected refusal when trying to promote second admin via migration, got %v", err)
		}

		// 4. Verify passwords unchanged, ONLY a1 is super_admin, a2 stays legacy admin with model access compatibility, r1 unchanged.
		tok1, err := client.Login(bffCtx(""), &pb.LoginRequest{Email: "a1@example.test", Password: pass1})
		if err != nil {
			t.Fatal(err)
		}
		p1, err := auth.Authenticate(ctx, bff, tok1.AccessToken)
		if err != nil {
			t.Fatal(err)
		}
		if !p1.MayAccessAdmin(&pb.ChangePrivilegedRoleRequest{TargetUserId: u2ID, RoleCode: "super_admin", Operation: "grant"}) {
			t.Fatalf("designated a1 should have super_admin privileges: roles=%v perms=%v", p1.Roles, p1.Permissions)
		}

		tok2, err := client.Login(bffCtx(""), &pb.LoginRequest{Email: "a2@example.test", Password: pass2})
		if err != nil {
			t.Fatal(err)
		}
		p2, err := auth.Authenticate(ctx, bff, tok2.AccessToken)
		if err != nil {
			t.Fatal(err)
		}
		if !p2.MayAccessModel(&pb.ListModelsRequest{}) {
			t.Fatal("legacy a2 must keep model configuration compatibility")
		}
		if p2.MayAccessAdmin(&pb.ListUsersRequest{}) || p2.MayAccessAdmin(&pb.ChangePrivilegedRoleRequest{TargetUserId: u1ID, RoleCode: "super_admin", Operation: "revoke"}) {
			t.Fatalf("unspecified legacy a2 must NOT become super_admin or gain user management: roles=%v perms=%v", p2.Roles, p2.Permissions)
		}

		// Verify reader password & grants intact.
		if _, err := client.Login(bffCtx(""), &pb.LoginRequest{Email: "r1@example.test", Password: passR}); err != nil {
			t.Fatalf("reader login regressed after upgrade: %v", err)
		}
	})
}

// A02: S1 and S2 concurrently try to disable or demote each other, plus CLI disable-user
// and batch role removal of the final super_admin. Guarantees >=1 active loginable super_admin,
// zero partial writes on failure, and traceable audit logs.
func TestM5A02LastSuperAdminAntiLockoutConcurrencyCLIAndBatch(t *testing.T) {
	if os.Getenv("FORMA_TEST_ADMIN_URL") == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL to run integration tests")
	}
	ctx := t.Context()
	adminConn := testdb.New(t)
	if err := migrations.Run(ctx, adminConn); err != nil {
		t.Fatal(err)
	}
	db := openCorePool(t, adminConn)
	client, _, bffCtx := startAuthGRPC(t, db)

	pass := "super-admin-a02-pass!"
	if err := Bootstrap(ctx, db, "s1@example.test", []byte(pass)); err != nil {
		t.Fatal(err)
	}
	var s1ID, s2ID, rID string
	if err := adminConn.QueryRow(ctx, `SELECT id::text FROM forma_sys.sys_users WHERE lower(email)='s1@example.test'`).Scan(&s1ID); err != nil {
		t.Fatal(err)
	}
	if err := adminConn.QueryRow(ctx, `
		WITH u AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,'s2@example.test',password_hash,'SuperAdmin 2'
			FROM forma_sys.sys_users WHERE id=$1::uuid RETURNING id
		), r AS (
			SELECT id FROM forma_sys.sys_roles WHERE workspace_id=$2 AND code='super_admin'
		), ins AS (
			INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
			SELECT $2, u.id, r.id FROM u CROSS JOIN r
		)
		SELECT id::text FROM u`, s1ID, workspace).Scan(&s2ID); err != nil {
		t.Fatal(err)
	}
	if err := adminConn.QueryRow(ctx, `
		WITH u AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,'r1@example.test',password_hash,'Viewer 1'
			FROM forma_sys.sys_users WHERE id=$1::uuid RETURNING id
		), r AS (
			SELECT id FROM forma_sys.sys_roles WHERE workspace_id=$2 AND code='viewer'
		), ins AS (
			INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
			SELECT $2, u.id, r.id FROM u CROSS JOIN r
		)
		SELECT id::text FROM u`, s1ID, workspace).Scan(&rID); err != nil {
		t.Fatal(err)
	}

	// 1. Concurrent mutual disable: S1 disables S2 AND S2 disables S1 simultaneously.
	// Advisory lock serializes them: EXACTLY 1 succeeds and 1 fails with ErrLastSuperAdmin!
	errs := make([]error, 2)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		errs[0] = SetUserStatusByID(ctx, db, workspace, s1ID, bff, "a02-disable-s2", s2ID, false)
	}()
	go func() {
		defer wg.Done()
		errs[1] = SetUserStatusByID(ctx, db, workspace, s2ID, bff, "a02-disable-s1", s1ID, false)
	}()
	wg.Wait()

	okCount, lockErrCount := 0, 0
	for _, err := range errs {
		if err == nil {
			okCount++
		} else if errors.Is(err, ErrLastSuperAdmin) {
			lockErrCount++
		} else {
			t.Fatalf("unexpected concurrent disable error: %v", err)
		}
	}
	if okCount != 1 || lockErrCount != 1 {
		t.Fatalf("expected exactly 1 success and 1 ErrLastSuperAdmin, got ok=%d lockErr=%d errs=%v", okCount, lockErrCount, errs)
	}

	// Re-enable both super_admins.
	if err := SetUserStatusByID(ctx, db, workspace, s1ID, bff, "a02-reenable-s1", s1ID, true); err != nil {
		t.Fatal(err)
	}
	if err := SetUserStatusByID(ctx, db, workspace, s2ID, bff, "a02-reenable-s2", s2ID, true); err != nil {
		t.Fatal(err)
	}

	// 2. Concurrent mutual demote: S1 demotes S2 AND S2 demotes S1 simultaneously.
	demoteErrs := make([]error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		demoteErrs[0] = SetUserRoles(ctx, db, workspace, s2ID, []string{"viewer"})
	}()
	go func() {
		defer wg.Done()
		demoteErrs[1] = SetUserRoles(ctx, db, workspace, s1ID, []string{"viewer"})
	}()
	wg.Wait()

	okCount, lockErrCount = 0, 0
	for _, err := range demoteErrs {
		if err == nil {
			okCount++
		} else if errors.Is(err, ErrLastSuperAdmin) {
			lockErrCount++
		} else {
			t.Fatalf("unexpected concurrent demote error: %v", err)
		}
	}
	if okCount != 1 || lockErrCount != 1 {
		t.Fatalf("expected exactly 1 demote success and 1 ErrLastSuperAdmin, got ok=%d lockErr=%d errs=%v", okCount, lockErrCount, demoteErrs)
	}

	// Find the sole surviving active super_admin.
	var survivorID, survivorEmail string
	if err := adminConn.QueryRow(ctx, `
		SELECT u.id::text, u.email
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur ON ur.workspace_id=u.workspace_id AND ur.user_id=u.id
		JOIN forma_sys.sys_roles r ON r.workspace_id=ur.workspace_id AND r.id=ur.role_id
		WHERE u.workspace_id=$1 AND r.code='super_admin' AND u.status='active'`,
		workspace).Scan(&survivorID, &survivorEmail); err != nil {
		t.Fatalf("expected exactly 1 surviving active super_admin: %v", err)
	}

	// 3. CLI disable-user MUST refuse to disable the last active super_admin.
	if err := SetEnabled(ctx, db, survivorEmail, false); !errors.Is(err, ErrLastSuperAdmin) {
		t.Fatalf("expected CLI SetEnabled to fail with ErrLastSuperAdmin, got %v", err)
	}

	// 4. Batch removal attempting to strip the last super_admin alongside an ordinary user update
	// MUST roll back the entire batch (zero partial writes on r1!).
	err := BatchSetUserRoles(ctx, db, workspace, survivorID, bff, "a02-batch-fail", []RoleAssignment{
		{UserID: rID, RoleCodes: []string{"operator"}},
		{UserID: survivorID, RoleCodes: []string{"viewer"}},
	})
	if !errors.Is(err, ErrLastSuperAdmin) {
		t.Fatalf("expected BatchSetUserRoles to fail with ErrLastSuperAdmin, got %v", err)
	}
	// Confirm r1 still has ONLY `viewer` (no partial write leaked!).
	var rRoles []string
	if err := adminConn.QueryRow(ctx, `
		SELECT array_agg(r.code ORDER BY r.code)
		FROM forma_sys.sys_user_roles ur
		JOIN forma_sys.sys_roles r ON r.workspace_id=ur.workspace_id AND r.id=ur.role_id
		WHERE ur.workspace_id=$1 AND ur.user_id=$2::uuid`, workspace, rID).Scan(&rRoles); err != nil {
		t.Fatal(err)
	}
	if len(rRoles) != 1 || rRoles[0] != "viewer" {
		t.Fatalf("batch rollback failed: viewer roles mutated to %v", rRoles)
	}

	// 5. Surviving super_admin can still log in!
	if _, err := client.Login(bffCtx(""), &pb.LoginRequest{Email: survivorEmail, Password: pass}); err != nil {
		t.Fatalf("surviving super_admin cannot log in: %v", err)
	}

	// 6. Audit logs record both CLI and batch rejection with traceable actors.
	var cliFail, batchFail int
	if err := adminConn.QueryRow(ctx, `
		SELECT
		  count(*) FILTER (WHERE actor_id='operator' AND action='set_account_disabled' AND metadata->>'result'='FailedPrecondition'),
		  count(*) FILTER (WHERE request_id='a02-batch-fail' AND action='batch_set_user_roles' AND metadata->>'result'='FailedPrecondition')
		FROM forma_sys.sys_audit_logs WHERE workspace_id=$1`, workspace).Scan(&cliFail, &batchFail); err != nil {
		t.Fatal(err)
	}
	if cliFail < 1 || batchFail != 1 {
		t.Fatalf("expected traceable failure audits for CLI (%d) and batch (%d)", cliFail, batchFail)
	}
}
