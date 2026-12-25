package adminsvc_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestAuditLogsReadOnlyQueryAndImmutabilityM511(t *testing.T) {
	h := setupHarness(t)
	s1Pass := "s1-audit-secret-pass!"
	if err := gateway.Bootstrap(h.ctx, h.db, "s1-audit@example.test", []byte(s1Pass)); err != nil {
		t.Fatal(err)
	}
	s1Tok := h.login(t, "s1-audit@example.test", s1Pass)

	// 1. Produce rich audit trail: create role, update role permissions (before/after diff),
	// create ordinary user, assign role (beforeRoles/afterRoles), and trigger a PermissionDenied failure.
	roleCreated, err := h.svc.CreateRole(h.bffCtx(s1Tok, "m511-role-create"), &pb.CreateRoleRequest{
		Code: "custom_ops", Name: "定制运营", Permissions: []string{"app:suppliers:read"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.UpdateRole(h.bffCtx(s1Tok, "m511-role-upd"), &pb.UpdateRoleRequest{
		RoleId: roleCreated.Role.Id, Name: "定制运营v2",
		Permissions:     []string{"app:suppliers:read", "app:suppliers:ai_query"},
		ExpectedVersion: roleCreated.Role.Version,
	}); err != nil {
		t.Fatal(err)
	}

	rPass := "viewer-audit-secret-pw!"
	uCreated, err := h.svc.CreateUser(h.bffCtx(s1Tok, "m511-user-create"), &pb.CreateUserRequest{
		Email: "viewer-audit@example.test", DisplayName: "只读测试员", Password: rPass, RoleCodes: []string{"viewer"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.AssignUserRoles(h.bffCtx(s1Tok, "m511-assign"), &pb.AssignUserRolesRequest{
		UserId: uCreated.User.Id, RoleCodes: []string{"viewer", "custom_ops"}, ExpectedVersion: uCreated.User.Version,
	}); err != nil {
		t.Fatal(err)
	}

	// Trigger unauthorized call to generate a PermissionDenied audit log.
	rTok := h.login(t, "viewer-audit@example.test", rPass)
	if _, err := h.svc.ListAuditLogs(h.bffCtx(rTok, "m511-denied-audit"), &pb.ListAuditLogsRequest{}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied for unauthorized audit query, got %v", err)
	}

	// AI delegation token (even from super_admin) must be denied on ListAuditLogs.
	del, err := h.auth.IssueDelegation(h.bffCtx(s1Tok, "m511-ai-del"), &pb.IssueDelegationRequest{Scope: "query"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ListAuditLogs(h.aiCtx(del.AccessToken), &pb.ListAuditLogsRequest{}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied for AI delegation on ListAuditLogs, got %v", err)
	}

	// 2. Request ID exact tracing + actor enrichment + before/after permission diff.
	byReq, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m511-q-req"), &pb.ListAuditLogsRequest{
		Action:    "admin_role_updated",
		RequestId: "m511-role-upd",
	})
	if err != nil {
		t.Fatal(err)
	}
	if byReq.Total != 1 || len(byReq.Items) != 1 {
		t.Fatalf("expected 1 admin_role_updated audit item for request m511-role-upd, got total=%d", byReq.Total)
	}
	item := byReq.Items[0]
	if item.ActorEmail != "s1-audit@example.test" || len(item.ActorRoles) == 0 || item.ActorRoles[0] != "super_admin" {
		t.Fatalf("expected enriched actor metadata, got email=%q roles=%v", item.ActorEmail, item.ActorRoles)
	}
	var meta map[string]any
	if err := json.Unmarshal(item.MetadataJson, &meta); err != nil {
		t.Fatal(err)
	}
	rawMeta := string(item.MetadataJson)
	if !strings.Contains(rawMeta, "beforePermissions") || !strings.Contains(rawMeta, "app:suppliers:ai_query") {
		t.Fatalf("expected before/after permission diff in metadata, got %s", rawMeta)
	}

	// 3. Filter by roleCode (`custom_ops`): finds role creation, role update, and role assignment!
	byRole, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m511-q-role"), &pb.ListAuditLogsRequest{
		RoleCode: "custom_ops",
	})
	if err != nil {
		t.Fatal(err)
	}
	if byRole.Total < 3 {
		t.Fatalf("expected >= 3 audit logs touching role custom_ops, got %d", byRole.Total)
	}

	// 4. Filter by actor email substring (`viewer-audit`) + result (`PermissionDenied` and `FAILED`).
	byFail, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m511-q-fail"), &pb.ListAuditLogsRequest{
		ActorId: "viewer-audit",
		Result:  "PermissionDenied",
	})
	if err != nil {
		t.Fatal(err)
	}
	if byFail.Total < 1 || byFail.Items[0].RequestId != "m511-denied-audit" {
		t.Fatalf("expected denied audit entry for viewer-audit, got total=%d items=%+v", byFail.Total, byFail.Items)
	}
	byFailedGroup, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m511-q-failed-group"), &pb.ListAuditLogsRequest{
		Result: "FAILED",
	})
	if err != nil {
		t.Fatal(err)
	}
	if byFailedGroup.Total < 1 {
		t.Fatalf("expected FAILED group filter to return denied/failed logs, got %d", byFailedGroup.Total)
	}

	// 5. Filter by time range (valid range, empty future range, and inverted range rejection).
	now := time.Now().UTC()
	byTime, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m511-q-time"), &pb.ListAuditLogsRequest{
		FromTime: now.Add(-5 * time.Minute).Format(time.RFC3339),
		ToTime:   now.Add(5 * time.Minute).Format(time.RFC3339),
	})
	if err != nil || byTime.Total < 4 {
		t.Fatalf("expected >= 4 audit entries in current time window, got total=%d err=%v", byTime.Total, err)
	}
	emptyFuture, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m511-q-future"), &pb.ListAuditLogsRequest{
		FromTime: now.Add(1 * time.Hour).Format(time.RFC3339),
	})
	if err != nil || emptyFuture.Total != 0 {
		t.Fatalf("expected 0 entries in future window, got total=%d err=%v", emptyFuture.Total, err)
	}
	if _, err := h.svc.ListAuditLogs(h.bffCtx(s1Tok, "m511-q-bad-time"), &pb.ListAuditLogsRequest{
		FromTime: now.Add(10 * time.Minute).Format(time.RFC3339),
		ToTime:   now.Add(-10 * time.Minute).Format(time.RFC3339),
	}); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("expected InvalidArgument for inverted time window, got %v", err)
	}

	// 6. Strict immutability: NO role (neither forma_core nor DB owner/superuser!) may UPDATE or DELETE sys_audit_logs!
	if _, err := h.db.Exec(h.ctx, `UPDATE forma_sys.sys_audit_logs SET action = 'tampered' WHERE id = $1`, item.Id); err == nil {
		t.Fatal("forma_core must NOT be able to UPDATE sys_audit_logs")
	}
	if _, err := h.db.Exec(h.ctx, `DELETE FROM forma_sys.sys_audit_logs WHERE id = $1`, item.Id); err == nil {
		t.Fatal("forma_core must NOT be able to DELETE sys_audit_logs")
	}
	if _, err := h.admin.Exec(h.ctx, `UPDATE forma_sys.sys_audit_logs SET action = 'tampered' WHERE id = $1`, item.Id); err == nil {
		t.Fatal("immutability trigger must block UPDATE on sys_audit_logs even for DB owner")
	}
	if _, err := h.admin.Exec(h.ctx, `DELETE FROM forma_sys.sys_audit_logs WHERE id = $1`, item.Id); err == nil {
		t.Fatal("immutability trigger must block DELETE on sys_audit_logs even for DB owner")
	}
}
