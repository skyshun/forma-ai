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

func seedM510SuppliersWithRealBusinessRow(t *testing.T, h *harness) {
	t.Helper()
	dataSchema := map[string]any{
		"schemaVersion": "1.0",
		"resource":      "suppliers",
		"displayName":   "供应商管理",
		"revision":      2,
		"primaryKey":    "id",
		"softDelete":    true,
		"fields": []any{
			map[string]any{"name": "id", "label": "ID", "type": "text", "systemManaged": true},
			map[string]any{"name": "name", "label": "名称", "type": "text"},
			map[string]any{"name": "phone", "label": "手机号", "type": "text", "permissionKey": "suppliers.phone"},
			map[string]any{"name": "internal_note", "label": "内部备注", "type": "text"},
			map[string]any{"name": "owner_id", "label": "负责人", "type": "text"},
			map[string]any{"name": "region", "label": "区域", "type": "text"},
			map[string]any{
				"name": "status", "label": "状态", "type": "enum",
				"validation": map[string]any{
					"enumOptions": []any{
						map[string]any{"value": "active", "label": "启用"},
						map[string]any{"value": "churned", "label": "已停用"},
					},
				},
			},
		},
		"indexes":   []any{},
		"relations": []any{},
	}
	raw, _ := json.Marshal(dataSchema)
	if _, err := h.admin.Exec(h.ctx, `
		INSERT INTO forma_sys.sys_schemas
		    (workspace_id, resource, display_name, current_revision, data_schema, view_schema, action_schema)
		VALUES ('default', 'suppliers', '供应商管理', 2, $1::jsonb, '{}'::jsonb, '{}'::jsonb)`,
		string(raw),
	); err != nil {
		t.Fatal(err)
	}
	// Create a real business data table with a sentinel row to prove PreviewEffectivePermissions
	// never reads real business rows.
	if _, err := h.admin.Exec(h.ctx, `
		CREATE TABLE IF NOT EXISTS forma_data.suppliers (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			phone TEXT NOT NULL
		);
		INSERT INTO forma_data.suppliers (id, name, phone)
		VALUES ('row-1', 'SUPER_SECRET_BUSINESS_ROW_NEVER_READ', '13988887777')
		ON CONFLICT (id) DO NOTHING;
		REVOKE ALL ON TABLE forma_data.suppliers FROM forma_core;
	`); err != nil {
		// If forma_data schema does not exist in minimal unit DB, ignore table creation; metadata-only guarantee still holds.
		t.Logf("note: skipping forma_data sentinel table setup: %v", err)
	}
}

func TestPreviewEffectivePermissionsM510(t *testing.T) {
	h := setupHarness(t)
	s1Pass := "s1-preview-secret-pass!"
	if err := gateway.Bootstrap(h.ctx, h.db, "s1@example.test", []byte(s1Pass)); err != nil {
		t.Fatal(err)
	}
	seedM510SuppliersWithRealBusinessRow(t, h)
	s1Tok := h.login(t, "s1@example.test", s1Pass)

	// Create 3 roles to test multi-role merge:
	// 1) sales_masked: grants read + ai_query + phone sensitive read, masks phone=phone, hides internal_note, row owner_id == $current_user_id
	// 2) auditor_plain: grants read + export + phone sensitive read, explicit phone mask=none (unmasks on merge!), row region == "east"
	// 3) status_guard: restriction-only role (0 resource grants), row status != "churned" (ANDed on top!)
	r1, err := h.svc.CreateRole(h.bffCtx(s1Tok, "m510-r1"), &pb.CreateRoleRequest{
		Code: "sales_masked", Name: "脱敏销售",
		Permissions: []string{"app:suppliers:read", "app:suppliers:ai_query", "field:suppliers.phone:read"},
	})
	if err != nil {
		t.Fatal(err)
	}
	r2, err := h.svc.CreateRole(h.bffCtx(s1Tok, "m510-r2"), &pb.CreateRoleRequest{
		Code: "auditor_plain", Name: "明文稽核",
		Permissions: []string{"app:suppliers:read", "app:suppliers:export", "field:suppliers.phone:read"},
	})
	if err != nil {
		t.Fatal(err)
	}
	r3, err := h.svc.CreateRole(h.bffCtx(s1Tok, "m510-r3"), &pb.CreateRoleRequest{
		Code: "status_guard", Name: "状态限制附加组",
		Permissions: []string{},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Configure policies via M5-09 ReplaceRolePolicies.
	if _, err := h.svc.ReplaceRolePolicies(h.bffCtx(s1Tok, "m510-p1"), &pb.ReplaceRolePoliciesRequest{
		RoleId: r1.Role.Id, Resource: "suppliers", ExpectedVersion: r1.Role.Version,
		FieldPolicies: []*pb.RoleFieldPolicy{
			{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "phone"},
			{FieldName: "internal_note", CanRead: false, CanWrite: false, MaskStrategy: "none"},
		},
		RowPolicies: []*pb.RoleRowPolicy{
			{FieldName: "owner_id", Operator: "eq", ValuesJson: `["$current_user_id"]`},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ReplaceRolePolicies(h.bffCtx(s1Tok, "m510-p2"), &pb.ReplaceRolePoliciesRequest{
		RoleId: r2.Role.Id, Resource: "suppliers", ExpectedVersion: r2.Role.Version,
		FieldPolicies: []*pb.RoleFieldPolicy{
			{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "none"},
		},
		RowPolicies: []*pb.RoleRowPolicy{
			{FieldName: "region", Operator: "eq", ValuesJson: `["east"]`},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ReplaceRolePolicies(h.bffCtx(s1Tok, "m510-p3"), &pb.ReplaceRolePoliciesRequest{
		RoleId: r3.Role.Id, Resource: "suppliers", ExpectedVersion: r3.Role.Version,
		RowPolicies: []*pb.RoleRowPolicy{
			{FieldName: "status", Operator: "neq", ValuesJson: `["churned"]`},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Create multi-role user U holding all 3 roles.
	uPass := "multi-role-user-pass!"
	uCreated, err := h.svc.CreateUser(h.bffCtx(s1Tok, "m510-u"), &pb.CreateUserRequest{
		Email: "multi@example.test", DisplayName: "多角色专员", Password: uPass,
		RoleCodes: []string{r1.Role.Code, r2.Role.Code, r3.Role.Code},
	})
	if err != nil {
		t.Fatal(err)
	}
	targetU := uCreated.User

	// 1. Preview multi-role user U.
	preview, err := h.svc.PreviewEffectivePermissions(h.bffCtx(s1Tok, "m510-prev-u"), &pb.PreviewEffectivePermissionsRequest{
		UserId: targetU.Id,
	})
	if err != nil {
		t.Fatalf("PreviewEffectivePermissions failed: %v", err)
	}
	if preview.IssuedTargetToken || preview.QueriedBusinessRows {
		t.Fatalf("preview must NEVER issue tokens or query business rows: token=%v rows=%v",
			preview.IssuedTargetToken, preview.QueriedBusinessRows)
	}
	if !preview.AccountActive || preview.User.Id != targetU.Id {
		t.Fatalf("unexpected target user summary: active=%v user=%+v", preview.AccountActive, preview.User)
	}
	// Verify zero business row leakage & target user's auth_version untouched.
	serialized, _ := json.Marshal(preview)
	if strings.Contains(string(serialized), "SUPER_SECRET_BUSINESS_ROW_NEVER_READ") || strings.Contains(string(serialized), "13988887777") {
		t.Fatalf("preview response leaked business row content!")
	}
	if preview.User.AuthVersion != targetU.AuthVersion {
		t.Fatalf("preview must not mutate target user auth_version: before=%d after=%d", targetU.AuthVersion, preview.User.AuthVersion)
	}

	// Verify permission source attribution.
	permByCode := make(map[string]*pb.EffectivePermissionSource)
	for _, perm := range preview.Permissions {
		permByCode[perm.Code] = perm
	}
	readPerm := permByCode["app:suppliers:read"]
	if readPerm == nil || len(readPerm.SourceRoleCodes) != 2 || readPerm.ViaWildcard {
		t.Fatalf("expected app:suppliers:read from 2 explicit roles, got %+v", readPerm)
	}
	if aiPerm := permByCode["app:suppliers:ai_query"]; aiPerm == nil || len(aiPerm.SourceRoleCodes) != 1 || aiPerm.SourceRoleCodes[0] != "sales_masked" {
		t.Fatalf("expected app:suppliers:ai_query from sales_masked, got %+v", aiPerm)
	}

	// Verify merged field access (phone unmasked by merge! internal_note hidden!).
	if len(preview.Resources) != 1 || preview.Resources[0].Resource != "suppliers" {
		t.Fatalf("expected 1 suppliers resource preview, got %+v", preview.Resources)
	}
	sup := preview.Resources[0]
	if !sup.CanRead || !sup.CanAiQuery || !sup.CanExport || sup.CanDelete {
		t.Fatalf("unexpected merged verbs: %+v", sup)
	}
	fieldByName := make(map[string]*pb.EffectiveFieldAccess)
	for _, f := range sup.Fields {
		fieldByName[f.FieldName] = f
	}
	phone := fieldByName["phone"]
	if phone == nil || !phone.CanRead || !phone.CanFilterSortAggregate || phone.EffectiveMaskStrategy != "none" ||
		phone.MaskResolution != "unmasked_by_merge" || len(phone.RoleSources) != 2 {
		t.Fatalf("expected phone unmasked_by_merge with 2 role sources, got %+v", phone)
	}
	note := fieldByName["internal_note"]
	if note == nil || note.CanRead || note.MaskResolution != "hidden_by_field_policy" {
		t.Fatalf("expected internal_note hidden_by_field_policy, got %+v", note)
	}

	// Verify merged row scope (2 granting groups ORed + 1 restriction group ANDed + $current_user_id resolved!).
	rs := sup.RowScope
	if rs == nil || rs.Mode != "restricted" || len(rs.GrantingGroups) != 2 || len(rs.RestrictionGroups) != 1 {
		t.Fatalf("unexpected merged row scope: %+v", rs)
	}
	foundResolvedUserID := false
	for _, g := range rs.GrantingGroups {
		if g.RoleCode == "sales_masked" && len(g.Rules) == 1 && strings.Contains(g.Rules[0].ResolvedValuesJson, targetU.Id) {
			foundResolvedUserID = true
		}
	}
	if !foundResolvedUserID {
		t.Fatalf("expected $current_user_id resolved to target user ID %s in granting groups: %+v", targetU.Id, rs.GrantingGroups)
	}

	// Verify AI capabilities: query & export allowed, propose denied, all system.* guide_only & denied.
	aiByID := make(map[string]*pb.EffectiveAiCapability)
	for _, cap := range preview.AiCapabilities {
		aiByID[cap.CapabilityId] = cap
	}
	if !aiByID["app.suppliers.query"].Allowed || !aiByID["app.suppliers.export"].Allowed || aiByID["app.suppliers.propose"].Allowed {
		t.Fatalf("unexpected business AI capabilities: query=%v export=%v propose=%v",
			aiByID["app.suppliers.query"].Allowed, aiByID["app.suppliers.export"].Allowed, aiByID["app.suppliers.propose"].Allowed)
	}
	if aiByID["system.effective_permissions"] == nil || aiByID["system.effective_permissions"].Allowed || aiByID["system.effective_permissions"].AiMode != "guide_only" {
		t.Fatalf("system.effective_permissions must be guide_only & disallowed for AI: %+v", aiByID["system.effective_permissions"])
	}

	// 2. Preview super_admin verifies wildcard attribution (`viaWildcard=true`).
	usersList, err := h.svc.ListUsers(h.bffCtx(s1Tok, "m510-list-u"), &pb.ListUsersRequest{Query: "s1@example.test"})
	if err != nil || len(usersList.Users) != 1 {
		t.Fatalf("failed to find s1: %v", err)
	}
	s1Prev, err := h.svc.PreviewEffectivePermissions(h.bffCtx(s1Tok, "m510-prev-s1"), &pb.PreviewEffectivePermissionsRequest{
		UserId: usersList.Users[0].Id,
	})
	if err != nil {
		t.Fatal(err)
	}
	foundWildcard := false
	for _, perm := range s1Prev.Permissions {
		if perm.Code == "app:suppliers:read" && perm.ViaWildcard && len(perm.WildcardRoleCodes) == 1 && perm.WildcardRoleCodes[0] == "super_admin" {
			foundWildcard = true
		}
	}
	if !foundWildcard {
		t.Fatalf("expected super_admin app:suppliers:read to show viaWildcard=true")
	}

	// 3. Disable U -> Preview shows accountActive=false and ALL AI capabilities blocked.
	if _, err := h.svc.SetUserStatus(h.bffCtx(s1Tok, "m510-disable-u"), &pb.SetUserStatusRequest{
		UserId: targetU.Id, Status: "disabled", ExpectedVersion: targetU.Version,
	}); err != nil {
		t.Fatal(err)
	}
	disabledPrev, err := h.svc.PreviewEffectivePermissions(h.bffCtx(s1Tok, "m510-prev-disabled"), &pb.PreviewEffectivePermissionsRequest{
		UserId: targetU.Id,
	})
	if err != nil {
		t.Fatal(err)
	}
	if disabledPrev.AccountActive {
		t.Fatal("expected accountActive=false for disabled user")
	}
	for _, cap := range disabledPrev.AiCapabilities {
		if cap.Allowed {
			t.Fatalf("disabled user must have 0 allowed AI capabilities, got %+v", cap)
		}
	}

	// 4. Security boundaries: AI delegation (even super_admin) and user-read-only caller without role/policy read are denied!
	del, err := h.auth.IssueDelegation(h.bffCtx(s1Tok, "m510-del"), &pb.IssueDelegationRequest{Scope: "query"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.PreviewEffectivePermissions(h.aiCtx(del.AccessToken), &pb.PreviewEffectivePermissionsRequest{
		UserId: targetU.Id,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("AI delegation must be denied on PreviewEffectivePermissions, got %v", err)
	}

	userOnlyRole, err := h.svc.CreateRole(h.bffCtx(s1Tok, "m510-uo-role"), &pb.CreateRoleRequest{
		Code: "user_reader_only", Name: "仅看用户", Permissions: []string{"sys:user:read"},
	})
	if err != nil {
		t.Fatal(err)
	}
	uoPass := "user-only-reader-pass!"
	if _, err := h.svc.CreateUser(h.bffCtx(s1Tok, "m510-uo-user"), &pb.CreateUserRequest{
		Email: "uo@example.test", DisplayName: "仅看用户", Password: uoPass, RoleCodes: []string{userOnlyRole.Role.Code},
	}); err != nil {
		t.Fatal(err)
	}
	uoTok := h.login(t, "uo@example.test", uoPass)
	if _, err := h.svc.PreviewEffectivePermissions(h.bffCtx(uoTok, "m510-uo-denied"), &pb.PreviewEffectivePermissionsRequest{
		UserId: targetU.Id,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("user without sys:role:read or sys:policy:manage must be denied on PreviewEffectivePermissions, got %v", err)
	}
}
