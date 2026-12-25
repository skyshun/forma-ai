package gateway

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

type m5Fixture struct {
	ValidPermissionCodes           []string `json:"validPermissionCodes"`
	InvalidPermissionCodes         []string `json:"invalidPermissionCodes"`
	ForbiddenCustomRolePermissions []string `json:"forbiddenCustomRolePermissions"`
}

func loadM5Fixture(t *testing.T) m5Fixture {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "contracts", "fixtures", "m5_permissions.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f m5Fixture
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestM5PermissionWhitelistAndCustomRoleBoundaries(t *testing.T) {
	f := loadM5Fixture(t)
	for _, code := range f.ValidPermissionCodes {
		if !ValidGrant(code) {
			t.Errorf("expected permission code %q to be valid", code)
		}
	}
	for _, code := range f.InvalidPermissionCodes {
		if ValidGrant(code) {
			t.Errorf("expected invalid permission code %q to be rejected", code)
		}
	}
	for _, code := range f.ForbiddenCustomRolePermissions {
		if IsAssignableCustomPermission(code) {
			t.Errorf("expected privileged/wildcard code %q to be rejected for custom roles", code)
		}
	}
	if !IsReservedRole("super_admin") || !IsReservedRole("admin") {
		t.Fatal("super_admin and admin must be marked reserved")
	}
	if IsReservedRole("app_admin") || IsReservedRole("viewer") {
		t.Fatal("preset business roles must not be treated as platform reserved roles")
	}
}

func TestM5AdminRejectionMatrixHumanAndAI(t *testing.T) {
	superAdminPerms := []string{
		"sys:super_admin:manage", "sys:model:manage",
		"sys:user:read", "sys:user:write", "sys:user:assign_role", "sys:user:reset_password",
		"sys:role:read", "sys:role:write", "sys:policy:manage", "sys:audit:read",
		"sys:schema:propose", "sys:schema:approve",
	}
	superAdmin := Principal{
		UserID: "u-s1", WorkspaceID: workspace, Service: bff, Scope: "human",
		Roles: []string{"super_admin"}, Permissions: superAdminPerms,
	}
	legacyAdmin := Principal{
		UserID: "u-legacy", WorkspaceID: workspace, Service: bff, Scope: "human",
		Roles: []string{"admin"}, Permissions: append(append([]string{}, adminPermissions...), "sys:model:manage"),
	}
	ordinaryAdmin := Principal{
		UserID: "u-a1", WorkspaceID: workspace, Service: bff, Scope: "human",
		Roles:       []string{"user_manager"},
		Permissions: []string{"sys:user:read", "sys:user:write", "sys:user:assign_role", "sys:role:read", "sys:role:write"},
	}
	viewer := Principal{
		UserID: "u-r1", WorkspaceID: workspace, Service: bff, Scope: "human",
		Roles: []string{"viewer"}, Permissions: []string{"app:suppliers:read"},
	}

	allAdminRequests := []any{
		&pb.ListUsersRequest{},
		&pb.CreateUserRequest{Email: "new@example.test", DisplayName: "New", Password: "long-enough-password", RoleCodes: []string{"viewer"}},
		&pb.UpdateUserProfileRequest{UserId: "u-r1", DisplayName: "Renamed", ExpectedVersion: 1},
		&pb.SetUserStatusRequest{UserId: "u-r1", Status: "disabled", ExpectedVersion: 1},
		&pb.ResetUserPasswordRequest{UserId: "u-r1", NewPassword: "new-long-password", ExpectedVersion: 1},
		&pb.AssignUserRolesRequest{UserId: "u-r1", RoleCodes: []string{"operator"}, ExpectedVersion: 1},
		&pb.ChangePrivilegedRoleRequest{TargetUserId: "u-a1", RoleCode: "super_admin", Operation: "grant", ExpectedVersion: 1, ReauthToken: "tok-1234567890123456", Reason: "backup"},
		&pb.VerifyReauthRequest{Password: "pw", Action: "change_privileged_role", TargetUserId: "u-a1", ExpectedVersion: 1},
		&pb.ListRolesRequest{},
		&pb.CreateRoleRequest{Code: "sales_ops", Name: "Sales Ops", Permissions: []string{"app:suppliers:read"}},
		&pb.UpdateRoleRequest{RoleId: "r-1", Name: "Sales Ops", Permissions: []string{"app:suppliers:read"}, ExpectedVersion: 1},
		&pb.DeleteRoleRequest{RoleId: "r-1", ExpectedVersion: 1},
		&pb.GetRolePoliciesRequest{RoleId: "r-1"},
		&pb.ReplaceRolePoliciesRequest{RoleId: "r-1", Resource: "suppliers", ExpectedVersion: 1},
		&pb.GetPermissionCatalogRequest{},
		&pb.PreviewEffectivePermissionsRequest{UserId: "u-r1"},
		&pb.ListAuditLogsRequest{},
	}

	// 1. ALL 7 AI delegation scopes are unconditionally denied on EVERY AdminService RPC,
	// even when carrying super_admin roles & full permissions!
	aiScopes := []string{"catalog", "propose", "route", "model_test", "generate", "query", "export"}
	for _, scope := range aiScopes {
		aiCaller := Principal{
			UserID: "u-s1", WorkspaceID: workspace, Service: ai, Scope: scope,
			Roles: []string{"super_admin", "admin"}, Permissions: superAdminPerms,
			Export: &ExportBinding{Resource: "suppliers", ActionID: "export_excel", Revision: 1},
		}
		for _, req := range allAdminRequests {
			if aiCaller.authorize(req) {
				t.Fatalf("AI caller with scope=%q was allowed on %T", scope, req)
			}
		}
	}

	// 2. No admin delegation scopes can ever be issued.
	for _, badScope := range []string{"admin", "user_manage", "role_manage", "super_admin", "audit"} {
		if superAdmin.authorize(&pb.IssueDelegationRequest{Scope: badScope}) {
			t.Fatalf("IssueDelegation accepted forbidden admin scope %q", badScope)
		}
	}

	// 3. Super admin can invoke valid human AdminService RPCs and model management.
	for _, req := range allAdminRequests {
		if !superAdmin.authorize(req) {
			t.Fatalf("super_admin was unexpectedly denied on %T", req)
		}
	}
	if !superAdmin.authorize(&pb.ListModelsRequest{}) || !legacyAdmin.authorize(&pb.ListModelsRequest{}) {
		t.Fatal("both super_admin and legacy admin must retain model management access")
	}

	// 4. Legacy admin does NOT automatically become super_admin or gain user/role admin writes.
	if legacyAdmin.authorize(&pb.ListUsersRequest{}) || legacyAdmin.authorize(&pb.ChangePrivilegedRoleRequest{
		TargetUserId: "u-r1", RoleCode: "super_admin", Operation: "grant",
	}) {
		t.Fatal("legacy admin must not automatically inherit user/super_admin management")
	}

	// 5. Ordinary admin can manage ordinary users/roles, but CANNOT touch ChangePrivilegedRole,
	// assign reserved roles, modify self, create reserved/wildcard/super_admin roles, or read audit without sys:audit:read.
	if !ordinaryAdmin.authorize(&pb.ListUsersRequest{}) || !ordinaryAdmin.authorize(&pb.AssignUserRolesRequest{
		UserId: "u-r1", RoleCodes: []string{"viewer"}, ExpectedVersion: 1,
	}) {
		t.Fatal("ordinary admin denied valid ordinary user operation")
	}
	deniedOrdinary := []any{
		&pb.ChangePrivilegedRoleRequest{TargetUserId: "u-r1", RoleCode: "super_admin", Operation: "grant"},
		&pb.AssignUserRolesRequest{UserId: "u-r1", RoleCodes: []string{"super_admin"}, ExpectedVersion: 1},
		&pb.AssignUserRolesRequest{UserId: "u-a1", RoleCodes: []string{"viewer"}, ExpectedVersion: 1}, // self-assignment
		&pb.SetUserStatusRequest{UserId: "u-a1", Status: "disabled", ExpectedVersion: 1},             // self-disable
		&pb.CreateRoleRequest{Code: "super_admin", Name: "Fake", Permissions: []string{"app:suppliers:read"}},
		&pb.CreateRoleRequest{Code: "sneaky", Name: "Sneaky", Permissions: []string{"sys:super_admin:manage"}},
		&pb.CreateRoleRequest{Code: "wild", Name: "Wild", Permissions: []string{"app:*:read"}},
		&pb.ListAuditLogsRequest{},
	}
	for _, req := range deniedOrdinary {
		if ordinaryAdmin.authorize(req) {
			t.Fatalf("ordinary admin was unexpectedly allowed on %T", req)
		}
	}

	// 6. Super admin ALSO cannot self-modify privileged role or self-disable.
	if superAdmin.authorize(&pb.ChangePrivilegedRoleRequest{
		TargetUserId: "u-s1", RoleCode: "super_admin", Operation: "revoke",
	}) {
		t.Fatal("super_admin must not modify own privileged role")
	}
	if superAdmin.authorize(&pb.SetUserStatusRequest{UserId: "u-s1", Status: "disabled", ExpectedVersion: 1}) {
		t.Fatal("super_admin must not disable own account")
	}

	// 7. Viewer is denied every AdminService RPC.
	for _, req := range allAdminRequests {
		if viewer.authorize(req) {
			t.Fatalf("viewer was unexpectedly allowed on %T", req)
		}
	}
}
