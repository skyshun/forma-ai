package adminsvc_test

import (
	"context"
	"net"
	"os"
	"strings"
	"sync"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/adminsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type harness struct {
	ctx    context.Context
	admin  *pgx.Conn
	db     *pgxpool.Pool
	auth   pb.AuthServiceClient
	svc    pb.AdminServiceClient
	bffKey string
	aiKey  string
}

func setupHarness(t *testing.T) *harness {
	t.Helper()
	if os.Getenv("FORMA_TEST_ADMIN_URL") == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL to run integration tests")
	}
	ctx := t.Context()
	adminConn := testdb.New(t)
	if err := migrations.Run(ctx, adminConn); err != nil {
		t.Fatal(err)
	}
	pcfg, err := pgxpool.ParseConfig(adminConn.Config().ConnString())
	if err != nil {
		t.Fatal(err)
	}
	pcfg.ConnConfig.Database = adminConn.Config().Database
	pcfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		_, err := c.Exec(ctx, "SET ROLE forma_core")
		return err
	}
	db, err := pgxpool.NewWithConfig(ctx, pcfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)

	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("41", 32),
		"CORE_BFF_KEY":     strings.Repeat("42", 32),
		"CORE_AI_KEY":      strings.Repeat("43", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	if err != nil {
		t.Fatal(err)
	}
	authSrv := gateway.New(db, cfg)
	adminSrv := adminsvc.New(db)
	grpcSrv := grpc.NewServer(grpc.UnaryInterceptor(authSrv.Unary))
	pb.RegisterAuthServiceServer(grpcSrv, authSrv)
	pb.RegisterAdminServiceServer(grpcSrv, adminSrv)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go grpcSrv.Serve(ln)
	t.Cleanup(grpcSrv.Stop)
	conn, err := grpc.NewClient(ln.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	return &harness{
		ctx:    ctx,
		admin:  adminConn,
		db:     db,
		auth:   pb.NewAuthServiceClient(conn),
		svc:    pb.NewAdminServiceClient(conn),
		bffKey: keys["CORE_BFF_KEY"],
		aiKey:  keys["CORE_AI_KEY"],
	}
}

func (h *harness) bffCtx(token, reqID string) context.Context {
	md := metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", h.bffKey)
	if token != "" {
		md.Set("authorization", "Bearer "+token)
	}
	if reqID != "" {
		md.Set("x-request-id", reqID)
	}
	return metadata.NewOutgoingContext(h.ctx, md)
}

func (h *harness) aiCtx(token string) context.Context {
	return metadata.NewOutgoingContext(h.ctx, metadata.Pairs(
		"x-forma-service", "ai",
		"x-forma-service-key", h.aiKey,
		"authorization", "Bearer "+token,
	))
}

func (h *harness) login(t *testing.T, email, password string) string {
	t.Helper()
	res, err := h.auth.Login(h.bffCtx("", ""), &pb.LoginRequest{Email: email, Password: password})
	if err != nil {
		t.Fatalf("login %s failed: %v", email, err)
	}
	return res.AccessToken
}

// Covers M5-03 acceptance criteria A02, A03, A04, plus AI rejection & credential non-leakage.
func TestAdminServiceA02A03A04AndAudit(t *testing.T) {
	h := setupHarness(t)
	s1Pass := "s1-super-secret-pass!"
	if err := gateway.Bootstrap(h.ctx, h.db, "s1@example.test", []byte(s1Pass)); err != nil {
		t.Fatal(err)
	}
	s1Tok := h.login(t, "s1@example.test", s1Pass)

	// 1. S1 creates S2 (ordinary user first), then promotes S2 via ChangePrivilegedRole with one-time reauth token.
	s2Pass := "s2-super-secret-pass!"
	s2Created, err := h.svc.CreateUser(h.bffCtx(s1Tok, "m503-create-s2"), &pb.CreateUserRequest{
		Email: "s2@example.test", DisplayName: "超管二号", Password: s2Pass, RoleCodes: []string{"viewer"},
	})
	if err != nil {
		t.Fatalf("create s2 failed: %v", err)
	}
	s2 := s2Created.User

	// Missing reauth token must be rejected on ChangePrivilegedRole.
	if _, err := h.svc.ChangePrivilegedRole(h.bffCtx(s1Tok, "m503-no-reauth"), &pb.ChangePrivilegedRoleRequest{
		TargetUserId: s2.Id, RoleCode: "super_admin", Operation: "grant", ExpectedVersion: s2.Version,
		ReauthToken: "invalid-token-1234567890", Reason: "备用超管",
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied without valid reauth token, got %v", err)
	}

	reauthGrant, err := h.svc.VerifyReauth(h.bffCtx(s1Tok, "m503-reauth-s2"), &pb.VerifyReauthRequest{
		Password: s1Pass, Action: "change_privileged_role", TargetUserId: s2.Id, ExpectedVersion: s2.Version,
	})
	if err != nil || reauthGrant.ReauthToken == "" {
		t.Fatalf("VerifyReauth failed: %v", err)
	}
	s2Promoted, err := h.svc.ChangePrivilegedRole(h.bffCtx(s1Tok, "m503-grant-s2"), &pb.ChangePrivilegedRoleRequest{
		TargetUserId: s2.Id, RoleCode: "super_admin", Operation: "grant", ExpectedVersion: s2.Version,
		ReauthToken: reauthGrant.ReauthToken, Reason: "双超管容灾",
	})
	if err != nil {
		t.Fatalf("ChangePrivilegedRole grant failed: %v", err)
	}
	s2 = s2Promoted.User
	// Replaying the consumed one-time reauth token MUST fail!
	if _, err := h.svc.ChangePrivilegedRole(h.bffCtx(s1Tok, "m503-replay-reauth"), &pb.ChangePrivilegedRoleRequest{
		TargetUserId: s2.Id, RoleCode: "super_admin", Operation: "revoke", ExpectedVersion: s2.Version,
		ReauthToken: reauthGrant.ReauthToken, Reason: "replay",
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("replayed one-time reauth token should fail, got %v", err)
	}

	// 2. A02 via gRPC: S1 and S2 concurrently try to revoke each other's super_admin role.
	usersList, err := h.svc.ListUsers(h.bffCtx(s1Tok, "m503-list-s"), &pb.ListUsersRequest{RoleCode: "super_admin"})
	if err != nil || usersList.Total != 2 {
		t.Fatalf("expected 2 super_admins, got total=%d err=%v", usersList.Total, err)
	}
	var s1 *pb.AdminUser
	for _, u := range usersList.Users {
		if u.Email == "s1@example.test" {
			s1 = u
		}
	}
	s2Tok := h.login(t, "s2@example.test", s2Pass)
	reauthS1RevokesS2, err := h.svc.VerifyReauth(h.bffCtx(s1Tok, "a02-reauth-1"), &pb.VerifyReauthRequest{
		Password: s1Pass, Action: "change_privileged_role", TargetUserId: s2.Id, ExpectedVersion: s2.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	reauthS2RevokesS1, err := h.svc.VerifyReauth(h.bffCtx(s2Tok, "a02-reauth-2"), &pb.VerifyReauthRequest{
		Password: s2Pass, Action: "change_privileged_role", TargetUserId: s1.Id, ExpectedVersion: s1.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	concErrs := make([]error, 2)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, concErrs[0] = h.svc.ChangePrivilegedRole(h.bffCtx(s1Tok, "a02-grpc-revoke-s2"), &pb.ChangePrivilegedRoleRequest{
			TargetUserId: s2.Id, RoleCode: "super_admin", Operation: "revoke", ExpectedVersion: s2.Version,
			ReauthToken: reauthS1RevokesS2.ReauthToken, Reason: "concurrent drill",
		})
	}()
	go func() {
		defer wg.Done()
		_, concErrs[1] = h.svc.ChangePrivilegedRole(h.bffCtx(s2Tok, "a02-grpc-revoke-s1"), &pb.ChangePrivilegedRoleRequest{
			TargetUserId: s1.Id, RoleCode: "super_admin", Operation: "revoke", ExpectedVersion: s1.Version,
			ReauthToken: reauthS2RevokesS1.ReauthToken, Reason: "concurrent drill",
		})
	}()
	wg.Wait()
	succeeded, rejected := 0, 0
	for _, e := range concErrs {
		if e == nil {
			succeeded++
		} else if c := status.Code(e); c == codes.FailedPrecondition || c == codes.PermissionDenied || c == codes.Unauthenticated {
			// Under lockWorkspaceAuthTx serialization, the second goroutine is either blocked by
			// ErrLastSuperAdmin (FailedPrecondition) or immediately invalidated by LockGrants
			// because the winner already revoked its super_admin role / bumped its auth_version!
			rejected++
		} else {
			t.Fatalf("unexpected A02 gRPC error: %v", e)
		}
	}
	if succeeded != 1 || rejected != 1 {
		t.Fatalf("A02 concurrent revoke expected 1 OK + 1 rejected, got ok=%d rejected=%d errs=%v", succeeded, rejected, concErrs)
	}
	// Verify exactly 1 active super_admin survives in PostgreSQL.
	var survivingCount int
	if err := h.admin.QueryRow(h.ctx, `
		SELECT COUNT(DISTINCT u.id)
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles ur ON ur.workspace_id=u.workspace_id AND ur.user_id=u.id
		JOIN forma_sys.sys_roles r ON r.workspace_id=ur.workspace_id AND r.id=ur.role_id
		WHERE u.workspace_id='default' AND r.code='super_admin' AND u.status='active'`).Scan(&survivingCount); err != nil || survivingCount != 1 {
		t.Fatalf("expected exactly 1 surviving active super_admin, got %d err=%v", survivingCount, err)
	}

	// Re-establish s1Tok as active super_admin (re-promote whichever was revoked so S1 can set up A03/A04 cleanly).
	var activeSuperTok string
	var activeSuperPass string
	if concErrs[0] == nil {
		activeSuperTok, activeSuperPass = s1Tok, s1Pass
	} else {
		activeSuperTok, activeSuperPass = s2Tok, s2Pass
	}
	_ = activeSuperPass

	// 3. A03: Create ordinary admin A with delegatable ordinary permissions (sys:user:*, sys:role:*, app:suppliers:read/create).
	mgrRole, err := h.svc.CreateRole(h.bffCtx(activeSuperTok, "a03-create-mgr-role"), &pb.CreateRoleRequest{
		Code: "ordinary_admin", Name: "普通管理员",
		Permissions: []string{
			"sys:user:read", "sys:user:write", "sys:user:assign_role", "sys:user:reset_password",
			"sys:role:read", "sys:role:write",
			"app:suppliers:read", "app:suppliers:create",
		},
	})
	if err != nil {
		t.Fatalf("create ordinary_admin role failed: %v", err)
	}
	supReaderRole, err := h.svc.CreateRole(h.bffCtx(activeSuperTok, "a03-create-sup-reader"), &pb.CreateRoleRequest{
		Code: "supplier_reader", Name: "供应商只读", Permissions: []string{"app:suppliers:read"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ordersAdminRole, err := h.svc.CreateRole(h.bffCtx(activeSuperTok, "a03-create-orders-del"), &pb.CreateRoleRequest{
		Code: "orders_deleter", Name: "订单删除员", Permissions: []string{"app:orders:delete"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = ordersAdminRole

	aPass := "ordinary-admin-pass-1!"
	aCreated, err := h.svc.CreateUser(h.bffCtx(activeSuperTok, "a03-create-a"), &pb.CreateUserRequest{
		Email: "a@example.test", DisplayName: "普通管理员A", Password: aPass, RoleCodes: []string{mgrRole.Role.Code},
	})
	if err != nil {
		t.Fatalf("create A failed: %v", err)
	}
	aTok := h.login(t, "a@example.test", aPass)

	// A creates R, updates R's profile, assigns supplier_reader, resets R's password, disables & re-enables R.
	rOldPass := "reader-initial-pass-1!"
	rNewPass := "reader-rotated-pass-2!"
	rCreated, err := h.svc.CreateUser(h.bffCtx(aTok, "a03-a-creates-r"), &pb.CreateUserRequest{
		Email: "r@example.test", DisplayName: "只读用户R", Password: rOldPass, RoleCodes: []string{"viewer"},
	})
	if err != nil {
		t.Fatalf("A creating R failed: %v", err)
	}
	rUser := rCreated.User
	rOldTok := h.login(t, "r@example.test", rOldPass)

	rProf, err := h.svc.UpdateUserProfile(h.bffCtx(aTok, "a03-a-updates-r"), &pb.UpdateUserProfileRequest{
		UserId: rUser.Id, DisplayName: "只读用户R-改名", ExpectedVersion: rUser.Version,
	})
	if err != nil || rProf.User.DisplayName != "只读用户R-改名" {
		t.Fatalf("A updating R profile failed: %v", err)
	}
	rUser = rProf.User

	rAssigned, err := h.svc.AssignUserRoles(h.bffCtx(aTok, "a03-a-assigns-r"), &pb.AssignUserRolesRequest{
		UserId: rUser.Id, RoleCodes: []string{supReaderRole.Role.Code}, ExpectedVersion: rUser.Version,
	})
	if err != nil {
		t.Fatalf("A assigning delegatable role to R failed: %v", err)
	}
	rUser = rAssigned.User
	// Old JWT must be invalidated after role change!
	if _, err := h.auth.VerifyToken(h.bffCtx("", ""), &pb.VerifyTokenRequest{AccessToken: rOldTok}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected old JWT invalidated after role assign, got %v", err)
	}

	rFreshTok := h.login(t, "r@example.test", rOldPass)
	rReset, err := h.svc.ResetUserPassword(h.bffCtx(aTok, "a03-a-resets-r"), &pb.ResetUserPasswordRequest{
		UserId: rUser.Id, NewPassword: rNewPass, ExpectedVersion: rUser.Version,
	})
	if err != nil {
		t.Fatalf("A resetting R password failed: %v", err)
	}
	rUser = rReset.User
	// Old password and old JWT must both fail immediately; new password succeeds.
	if _, err := h.auth.Login(h.bffCtx("", ""), &pb.LoginRequest{Email: "r@example.test", Password: rOldPass}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("old password must fail after reset, got %v", err)
	}
	if _, err := h.auth.VerifyToken(h.bffCtx("", ""), &pb.VerifyTokenRequest{AccessToken: rFreshTok}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("old JWT must fail after password reset, got %v", err)
	}
	rPostResetTok := h.login(t, "r@example.test", rNewPass)

	rDisabled, err := h.svc.SetUserStatus(h.bffCtx(aTok, "a03-a-disables-r"), &pb.SetUserStatusRequest{
		UserId: rUser.Id, Status: "disabled", ExpectedVersion: rUser.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	rUser = rDisabled.User
	if _, err := h.auth.VerifyToken(h.bffCtx("", ""), &pb.VerifyTokenRequest{AccessToken: rPostResetTok}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("JWT must fail when disabled, got %v", err)
	}
	rEnabled, err := h.svc.SetUserStatus(h.bffCtx(aTok, "a03-a-enables-r"), &pb.SetUserStatusRequest{
		UserId: rUser.Id, Status: "active", ExpectedVersion: rUser.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	rUser = rEnabled.User
	// Even after re-enable, the pre-disable JWT remains invalid!
	if _, err := h.auth.VerifyToken(h.bffCtx("", ""), &pb.VerifyTokenRequest{AccessToken: rPostResetTok}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("pre-disable JWT must remain invalid after re-enable, got %v", err)
	}
	_ = h.login(t, "r@example.test", rNewPass)

	// A03 privileged denials: A tries to reset surviving super_admin, self-promote, or over-delegate orders:delete!
	survivingSuperID := s1.Id
	if concErrs[0] != nil {
		survivingSuperID = s2.Id
	}
	if _, err := h.svc.ResetUserPassword(h.bffCtx(aTok, "a03-a-reset-super"), &pb.ResetUserPasswordRequest{
		UserId: survivingSuperID, NewPassword: "hijack-password-123!", ExpectedVersion: 1,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("A resetting super_admin password must be denied, got %v", err)
	}
	if _, err := h.svc.AssignUserRoles(h.bffCtx(aTok, "a03-a-self-assign"), &pb.AssignUserRolesRequest{
		UserId: aCreated.User.Id, RoleCodes: []string{supReaderRole.Role.Code}, ExpectedVersion: aCreated.User.Version,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("A modifying own roles must be denied, got %v", err)
	}
	if _, err := h.svc.ChangePrivilegedRole(h.bffCtx(aTok, "a03-a-promote-self"), &pb.ChangePrivilegedRoleRequest{
		TargetUserId: aCreated.User.Id, RoleCode: "super_admin", Operation: "grant",
		ExpectedVersion: aCreated.User.Version, ReauthToken: "fake-token-1234567890", Reason: "self",
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("A calling ChangePrivilegedRole must be denied, got %v", err)
	}
	if _, err := h.svc.AssignUserRoles(h.bffCtx(aTok, "a03-a-over-delegate"), &pb.AssignUserRolesRequest{
		UserId: rUser.Id, RoleCodes: []string{"orders_deleter"}, ExpectedVersion: rUser.Version,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("A assigning role with unheld permission app:orders:delete must be denied, got %v", err)
	}

	// 4. A04: Shared role protection, reserved role cloning/editing, stale version conflict (409), and role shrinkage revocation.
	// A cannot edit their own shared role `ordinary_admin`!
	if _, err := h.svc.UpdateRole(h.bffCtx(aTok, "a04-edit-own-role"), &pb.UpdateRoleRequest{
		RoleId: mgrRole.Role.Id, Name: "篡改自身角色", Permissions: []string{"app:suppliers:read"}, ExpectedVersion: mgrRole.Role.Version,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("A editing own shared role must be denied, got %v", err)
	}
	// Cloning/creating reserved role or wildcard role must be denied.
	if _, err := h.svc.CreateRole(h.bffCtx(aTok, "a04-clone-super"), &pb.CreateRoleRequest{
		Code: "super_admin", Name: "克隆超管", Permissions: []string{"app:suppliers:read"},
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("creating reserved role code must be denied, got %v", err)
	}
	if _, err := h.svc.CreateRole(h.bffCtx(aTok, "a04-wildcard-role"), &pb.CreateRoleRequest{
		Code: "wild_copy", Name: "通配角色", Permissions: []string{"app:*:read"},
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("creating wildcard role must be denied, got %v", err)
	}

	// Stale optimistic lock conflict: two pages read supplier_reader at v1; first saves -> v2, second with v1 gets Aborted!
	rTokBeforeShrink := h.login(t, "r@example.test", rNewPass)
	v1 := supReaderRole.Role.Version
	updatedRole, err := h.svc.UpdateRole(h.bffCtx(aTok, "a04-save-v2"), &pb.UpdateRoleRequest{
		RoleId: supReaderRole.Role.Id, Name: "供应商只读-v2", Permissions: []string{"app:suppliers:read", "app:suppliers:create"}, ExpectedVersion: v1,
	})
	if err != nil || updatedRole.Role.Version != v1+1 {
		t.Fatalf("first role update failed: %v", err)
	}
	// Stale second save with v1 MUST return Aborted and NOT overwrite v2!
	if _, err := h.svc.UpdateRole(h.bffCtx(aTok, "a04-stale-v1"), &pb.UpdateRoleRequest{
		RoleId: supReaderRole.Role.Id, Name: "旧页面覆盖", Permissions: []string{"app:suppliers:read"}, ExpectedVersion: v1,
	}); status.Code(err) != codes.Aborted {
		t.Fatalf("expected Aborted (409) on stale role version, got %v", err)
	}
	// Role permission change must have bumped member R's auth_version, invalidating old JWT immediately!
	if _, err := h.auth.VerifyToken(h.bffCtx("", ""), &pb.VerifyTokenRequest{AccessToken: rTokBeforeShrink}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("member JWT should be invalidated after role permission change, got %v", err)
	}

	// 5. AI delegation from super_admin calling AdminService MUST be rejected!
	aiRouteTok, err := h.auth.IssueDelegation(h.bffCtx(activeSuperTok, "m503-issue-route"), &pb.IssueDelegationRequest{Scope: "route"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ListUsers(h.aiCtx(aiRouteTok.AccessToken), &pb.ListUsersRequest{}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("AI delegation must be denied AdminService.ListUsers, got %v", err)
	}

	// 6. Verify permission catalog returns fixed admin guide_only capabilities & audit logs contain ZERO leaked secrets.
	cat, err := h.svc.GetPermissionCatalog(h.bffCtx(activeSuperTok, "m503-catalog"), &pb.GetPermissionCatalogRequest{})
	if err != nil || len(cat.Permissions) < 12 || len(cat.AiCapabilities) < 4 {
		t.Fatalf("unexpected permission catalog: perms=%d caps=%d err=%v", len(cat.Permissions), len(cat.AiCapabilities), err)
	}
	for _, c := range cat.AiCapabilities {
		if c.Category == "system_admin" && (c.AiMode != "guide_only" || c.DelegationScope != "") {
			t.Fatalf("system_admin capability must stay guide_only with empty scope: %+v", c)
		}
	}
	audits, err := h.svc.ListAuditLogs(h.bffCtx(activeSuperTok, "m503-audits"), &pb.ListAuditLogsRequest{Page: 1, PageSize: 50})
	if err != nil || audits.Total < 5 {
		t.Fatalf("expected audit logs recorded, total=%d err=%v", audits.Total, err)
	}
	var secretLeaks int
	if err := h.admin.QueryRow(h.ctx, `
		SELECT count(*) FROM forma_sys.sys_audit_logs
		WHERE strpos(metadata::text, $1) > 0 OR strpos(metadata::text, $2) > 0 OR strpos(metadata::text, $3) > 0 OR strpos(metadata::text, $4) > 0`,
		s1Pass, rOldPass, rNewPass, reauthGrant.ReauthToken).Scan(&secretLeaks); err != nil || secretLeaks != 0 {
		t.Fatalf("credentials leaked into sys_audit_logs: leaks=%d err=%v", secretLeaks, err)
	}
}
