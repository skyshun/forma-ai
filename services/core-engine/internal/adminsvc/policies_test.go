package adminsvc_test

import (
	"encoding/json"
	"strings"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func seedPublishedSuppliersSchema(t *testing.T, h *harness) {
	t.Helper()
	dataSchema := map[string]any{
		"schemaVersion": "1.0",
		"resource":      "suppliers",
		"displayName":   "供应商管理",
		"revision":      1,
		"primaryKey":    "id",
		"softDelete":    true,
		"fields": []any{
			map[string]any{"name": "id", "label": "ID", "type": "text", "systemManaged": true},
			map[string]any{"name": "name", "label": "名称", "type": "text"},
			map[string]any{"name": "phone", "label": "手机号", "type": "text", "permissionKey": "suppliers.phone"},
			map[string]any{"name": "owner_id", "label": "负责人", "type": "text"},
			map[string]any{
				"name": "status", "label": "状态", "type": "enum",
				"validation": map[string]any{
					"enumOptions": []any{
						map[string]any{"value": "active", "label": "启用"},
						map[string]any{"value": "paused", "label": "停用"},
					},
				},
			},
			map[string]any{"name": "score", "label": "评分", "type": "integer"},
			map[string]any{"name": "extra_json", "label": "扩展信息", "type": "json"},
			map[string]any{"name": "legacy_code", "label": "旧编码", "type": "text", "deprecatedAt": "2026-01-01T00:00:00Z"},
		},
		"indexes":   []any{},
		"relations": []any{},
	}
	raw, _ := json.Marshal(dataSchema)
	if _, err := h.admin.Exec(h.ctx, `
		INSERT INTO forma_sys.sys_schemas
		    (workspace_id, resource, display_name, current_revision, data_schema, view_schema, action_schema)
		VALUES ('default', 'suppliers', '供应商管理', 1, $1::jsonb, '{}'::jsonb, '{}'::jsonb)`,
		string(raw),
	); err != nil {
		t.Fatal(err)
	}
}

func TestAdminServiceRolePoliciesM509(t *testing.T) {
	h := setupHarness(t)
	s1Pass := "s1-policy-secret-pass!"
	if err := gateway.Bootstrap(h.ctx, h.db, "s1@example.test", []byte(s1Pass)); err != nil {
		t.Fatal(err)
	}
	seedPublishedSuppliersSchema(t, h)
	s1Tok := h.login(t, "s1@example.test", s1Pass)

	// Create ordinary business role + member user R.
	roleResp, err := h.svc.CreateRole(h.bffCtx(s1Tok, "m509-create-role"), &pb.CreateRoleRequest{
		Code: "supplier_viewer", Name: "供应商只读",
		Permissions: []string{"app:suppliers:read", "app:suppliers:ai_query", "field:suppliers.phone:read"},
	})
	if err != nil {
		t.Fatalf("create role failed: %v", err)
	}
	role := roleResp.Role

	rPass := "viewer-secret-password!"
	rResp, err := h.svc.CreateUser(h.bffCtx(s1Tok, "m509-create-r"), &pb.CreateUserRequest{
		Email: "r@example.test", DisplayName: "只读成员", Password: rPass, RoleCodes: []string{role.Code},
	})
	if err != nil {
		t.Fatalf("create R failed: %v", err)
	}
	rTokBefore := h.login(t, "r@example.test", rPass)

	// 1. GetPermissionCatalog includes guide_only system.policies capability.
	cat, err := h.svc.GetPermissionCatalog(h.bffCtx(s1Tok, "m509-cat"), &pb.GetPermissionCatalogRequest{})
	if err != nil {
		t.Fatalf("GetPermissionCatalog failed: %v", err)
	}
	foundPolicyCap := false
	for _, cap := range cat.AiCapabilities {
		if cap.CapabilityId == "system.policies" {
			foundPolicyCap = true
			if cap.AiMode != "guide_only" || cap.DelegationScope != "" {
				t.Fatalf("system.policies must be guide_only with empty delegationScope, got %+v", cap)
			}
		}
	}
	if !foundPolicyCap {
		t.Fatal("expected system.policies in GetPermissionCatalog")
	}

	// 2. GetRolePolicies returns published resource metadata and supported operators/masks/variables.
	got, err := h.svc.GetRolePolicies(h.bffCtx(s1Tok, "m509-get-init"), &pb.GetRolePoliciesRequest{RoleId: role.Id})
	if err != nil {
		t.Fatalf("GetRolePolicies failed: %v", err)
	}
	if len(got.Resources) != 1 || got.Resources[0].Resource != "suppliers" {
		t.Fatalf("unexpected resources: %+v", got.Resources)
	}
	if len(got.SupportedOperators) != 3 || len(got.SupportedMaskStrategies) != 5 || len(got.SupportedVariables) != 2 {
		t.Fatalf("unexpected supported metadata: ops=%v masks=%v vars=%v",
			got.SupportedOperators, got.SupportedMaskStrategies, got.SupportedVariables)
	}

	// 3. Reject invalid/SQL/unsafe payloads atomically (zero partial writes).
	badRequests := []*pb.ReplaceRolePoliciesRequest{
		// Unsupported SQL-like operator
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			RowPolicies: []*pb.RoleRowPolicy{{FieldName: "owner_id", Operator: "like", ValuesJson: `["%"]`}}},
		// Unknown dynamic variable
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			RowPolicies: []*pb.RoleRowPolicy{{FieldName: "owner_id", Operator: "eq", ValuesJson: `["$root"]`}}},
		// Trailing JSON / raw SQL injection attempt
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			RowPolicies: []*pb.RoleRowPolicy{{FieldName: "owner_id", Operator: "eq", ValuesJson: `["u1"] OR 1=1`}}},
		// eq with 2 values
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			RowPolicies: []*pb.RoleRowPolicy{{FieldName: "status", Operator: "eq", ValuesJson: `["active","paused"]`}}},
		// Invalid enum value
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			RowPolicies: []*pb.RoleRowPolicy{{FieldName: "status", Operator: "eq", ValuesJson: `["deleted"]`}}},
		// Deprecated field
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			FieldPolicies: []*pb.RoleFieldPolicy{{FieldName: "legacy_code", CanRead: true, CanWrite: false, MaskStrategy: "none"}}},
		// JSON field in row policy
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			RowPolicies: []*pb.RoleRowPolicy{{FieldName: "extra_json", Operator: "eq", ValuesJson: `["x"]`}}},
		// System-managed field writable
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			FieldPolicies: []*pb.RoleFieldPolicy{{FieldName: "id", CanRead: true, CanWrite: true, MaskStrategy: "none"}}},
		// Duplicate field policy
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			FieldPolicies: []*pb.RoleFieldPolicy{
				{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "phone"},
				{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "full"},
			}},
		// Type mismatch: string on integer field
		{RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
			RowPolicies: []*pb.RoleRowPolicy{{FieldName: "score", Operator: "eq", ValuesJson: `["not-a-number"]`}}},
		// Unknown published resource
		{RoleId: role.Id, Resource: "ghost_table", ExpectedVersion: role.Version},
	}
	for i, bad := range badRequests {
		if _, err := h.svc.ReplaceRolePolicies(h.bffCtx(s1Tok, "m509-bad"), bad); status.Code(err) != codes.InvalidArgument {
			t.Fatalf("case %d: expected InvalidArgument, got %v", i, err)
		}
	}

	// 4. Reserved role (super_admin) cannot have policies edited.
	rolesList, err := h.svc.ListRoles(h.bffCtx(s1Tok, "m509-list-roles"), &pb.ListRolesRequest{})
	if err != nil {
		t.Fatal(err)
	}
	var superRoleID string
	var superRoleVer int32
	for _, item := range rolesList.Roles {
		if item.Code == "super_admin" {
			superRoleID = item.Id
			superRoleVer = item.Version
		}
	}
	if _, err := h.svc.ReplaceRolePolicies(h.bffCtx(s1Tok, "m509-reserved"), &pb.ReplaceRolePoliciesRequest{
		RoleId: superRoleID, Resource: "suppliers", ExpectedVersion: superRoleVer,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied on reserved super_admin role, got %v", err)
	}

	// 5. AI delegation token (even issued by super_admin) is unconditionally rejected on GetRolePolicies & ReplaceRolePolicies.
	del, err := h.auth.IssueDelegation(h.bffCtx(s1Tok, "m509-del"), &pb.IssueDelegationRequest{Scope: "query"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.GetRolePolicies(h.aiCtx(del.AccessToken), &pb.GetRolePoliciesRequest{RoleId: role.Id}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected AI delegation denied on GetRolePolicies, got %v", err)
	}
	if _, err := h.svc.ReplaceRolePolicies(h.aiCtx(del.AccessToken), &pb.ReplaceRolePoliciesRequest{
		RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected AI delegation denied on ReplaceRolePolicies, got %v", err)
	}

	// 6. Valid ReplaceRolePolicies commits atomically, bumps role version & member auth_version, and writes audit diff.
	saved, err := h.svc.ReplaceRolePolicies(h.bffCtx(s1Tok, "m509-save-v1"), &pb.ReplaceRolePoliciesRequest{
		RoleId:   role.Id,
		Resource: "suppliers",
		FieldPolicies: []*pb.RoleFieldPolicy{
			{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "phone"},
			{FieldName: "score", CanRead: false, CanWrite: false, MaskStrategy: "none"},
		},
		RowPolicies: []*pb.RoleRowPolicy{
			{FieldName: "owner_id", Operator: "eq", ValuesJson: `["$current_user_id"]`},
			{FieldName: "status", Operator: "in", ValuesJson: `["active","paused"]`},
		},
		ExpectedVersion: role.Version,
	})
	if err != nil {
		t.Fatalf("ReplaceRolePolicies failed: %v", err)
	}
	if saved.Role.Version != role.Version+1 {
		t.Fatalf("expected role version %d, got %d", role.Version+1, saved.Role.Version)
	}
	if len(saved.FieldPolicies) != 2 || len(saved.RowPolicies) != 2 {
		t.Fatalf("unexpected saved policies: fields=%d rows=%d", len(saved.FieldPolicies), len(saved.RowPolicies))
	}

	// Member R's old JWT must immediately fail verification because auth_version was bumped.
	if _, err := h.auth.VerifyToken(h.bffCtx("", ""), &pb.VerifyTokenRequest{AccessToken: rTokBefore}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected member R old token invalidated after policy change, got %v", err)
	}
	// Stale expectedVersion must return Aborted (409).
	if _, err := h.svc.ReplaceRolePolicies(h.bffCtx(s1Tok, "m509-stale"), &pb.ReplaceRolePoliciesRequest{
		RoleId: role.Id, Resource: "suppliers", ExpectedVersion: role.Version,
	}); status.Code(err) != codes.Aborted {
		t.Fatalf("expected Aborted (409) for stale expectedVersion, got %v", err)
	}

	// Audit log must record before/after policy summary with request ID.
	audits, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m509-audit"), &pb.ListAuditLogsRequest{
		Action: "admin_role_policies_updated", RequestId: "m509-save-v1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if audits.Total != 1 {
		t.Fatalf("expected 1 audit log entry, got total=%d", audits.Total)
	}
	var auditMeta map[string]any
	if err := json.Unmarshal(audits.Items[0].MetadataJson, &auditMeta); err != nil {
		t.Fatalf("unmarshal audit metadata failed: %v", err)
	}
	metaRaw := string(audits.Items[0].MetadataJson)
	if auditMeta["targetResource"] != "suppliers" || !strings.Contains(metaRaw, "phone") || !strings.Contains(metaRaw, "$current_user_id") {
		t.Fatalf("unexpected audit metadata: %s", metaRaw)
	}

	// 7. Non-super-admin holding a policy role cannot edit their own role (touchesSelf).
	pmRoleResp, err := h.svc.CreateRole(h.bffCtx(s1Tok, "m509-pm-role"), &pb.CreateRoleRequest{
		Code: "policy_admin", Name: "策略管理员",
		Permissions: []string{"sys:role:read", "sys:policy:manage"},
	})
	if err != nil {
		t.Fatal(err)
	}
	pmPass := "policy-admin-secret-pw!"
	if _, err := h.svc.CreateUser(h.bffCtx(s1Tok, "m509-pm-user"), &pb.CreateUserRequest{
		Email: "pm@example.test", DisplayName: "策略管理员", Password: pmPass, RoleCodes: []string{pmRoleResp.Role.Code},
	}); err != nil {
		t.Fatal(err)
	}
	pmTok := h.login(t, "pm@example.test", pmPass)
	if _, err := h.svc.ReplaceRolePolicies(h.bffCtx(pmTok, "m509-self-role"), &pb.ReplaceRolePoliciesRequest{
		RoleId: pmRoleResp.Role.Id, Resource: "suppliers", ExpectedVersion: pmRoleResp.Role.Version,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied when editing own role policies, got %v", err)
	}
	// Pure security admin (no row/field restrictions) CAN edit ordinary business role policies.
	pmUpdate, err := h.svc.ReplaceRolePolicies(h.bffCtx(pmTok, "m509-pm-ok"), &pb.ReplaceRolePoliciesRequest{
		RoleId:          role.Id,
		Resource:        "suppliers",
		FieldPolicies:   []*pb.RoleFieldPolicy{{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "last4"}},
		RowPolicies:     []*pb.RoleRowPolicy{{FieldName: "owner_id", Operator: "eq", ValuesJson: `["$current_user_id"]`}},
		ExpectedVersion: saved.Role.Version,
	})
	if err != nil {
		t.Fatalf("expected pure policy admin to update ordinary role policies, got %v", err)
	}
	if pmUpdate.Role.Version != saved.Role.Version+1 {
		t.Fatalf("expected incremented version, got %d", pmUpdate.Role.Version)
	}
	_ = rResp
}
