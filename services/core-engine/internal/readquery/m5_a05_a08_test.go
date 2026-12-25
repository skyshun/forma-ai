package readquery_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/adminsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/aisession"
	"github.com/forma-ai/forma/services/core-engine/internal/asyncjobs"
	"github.com/forma-ai/forma/services/core-engine/internal/crud"
	"github.com/forma-ai/forma/services/core-engine/internal/exportsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/proposal"
	"github.com/forma-ai/forma/services/core-engine/internal/readquery"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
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

// Covers M5-04 acceptance criteria A05, A07, and A08 on live PostgreSQL 16.
func TestM5DynamicPermissionsA05A07A08(t *testing.T) {
	if os.Getenv("FORMA_TEST_ADMIN_URL") == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL to run integration tests")
	}
	ctx := t.Context()
	adminConn := testdb.New(t)
	if err := migrations.Run(ctx, adminConn); err != nil {
		t.Fatal(err)
	}
	previewConn := testdb.New(t)
	openPool := func(conn *pgx.Conn, role string, ro bool) *pgxpool.Pool {
		pcfg, err := pgxpool.ParseConfig(conn.Config().ConnString())
		if err != nil {
			t.Fatal(err)
		}
		pcfg.ConnConfig.Database = conn.Config().Database
		pcfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			stmt := "SET ROLE " + role
			if ro {
				stmt += "; SET default_transaction_read_only = on; SET statement_timeout = '15s'"
			}
			_, err := c.Exec(ctx, stmt)
			return err
		}
		pool, err := pgxpool.NewWithConfig(ctx, pcfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(pool.Close)
		return pool
	}
	db := openPool(adminConn, "forma_core", false)
	ro := openPool(adminConn, "forma_readonly", true)
	preview := openPool(previewConn, "forma_core", false)

	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("51", 32),
		"CORE_BFF_KEY":     strings.Repeat("52", 32),
		"CORE_AI_KEY":      strings.Repeat("53", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	if err != nil {
		t.Fatal(err)
	}
	authSrv := gateway.New(db, cfg)
	regSrv, err := registry.New(db, nil)
	if err != nil {
		t.Fatal(err)
	}
	propSrv, err := proposal.New(db, preview, nil, regSrv.Validator())
	if err != nil {
		t.Fatal(err)
	}
	crudSrv := crud.New(db, regSrv.Validator())
	querySrv := readquery.New(db, ro, regSrv.Validator())
	exportSrv := exportsvc.New(db, ro, regSrv.Validator())
	sessionSrv := aisession.New(db)
	adminSrv := adminsvc.New(db)

	grpcSrv := grpc.NewServer(
		grpc.UnaryInterceptor(authSrv.Unary),
		grpc.StreamInterceptor(authSrv.Stream),
	)
	pb.RegisterAuthServiceServer(grpcSrv, authSrv)
	pb.RegisterRegistryServiceServer(grpcSrv, regSrv)
	pb.RegisterProposalServiceServer(grpcSrv, propSrv)
	pb.RegisterCrudServiceServer(grpcSrv, crudSrv)
	pb.RegisterQueryServiceServer(grpcSrv, querySrv)
	pb.RegisterExportServiceServer(grpcSrv, exportSrv)
	pb.RegisterAiSessionServiceServer(grpcSrv, sessionSrv)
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

	authC := pb.NewAuthServiceClient(conn)
	regC := pb.NewRegistryServiceClient(conn)
	propC := pb.NewProposalServiceClient(conn)
	crudC := pb.NewCrudServiceClient(conn)
	queryC := pb.NewQueryServiceClient(conn)
	exportC := pb.NewExportServiceClient(conn)
	sessC := pb.NewAiSessionServiceClient(conn)
	adminC := pb.NewAdminServiceClient(conn)

	bffCtx := func(tok string) context.Context {
		md := metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
		if tok != "" {
			md.Set("authorization", "Bearer "+tok)
		}
		return metadata.NewOutgoingContext(ctx, md)
	}
	aiCtx := func(tok string) context.Context {
		return metadata.NewOutgoingContext(ctx, metadata.Pairs(
			"x-forma-service", "ai", "x-forma-service-key", keys["CORE_AI_KEY"],
			"authorization", "Bearer "+tok,
		))
	}
	login := func(email, pw string) string {
		res, err := authC.Login(bffCtx(""), &pb.LoginRequest{Email: email, Password: pw})
		if err != nil {
			t.Fatalf("login %s failed: %v", email, err)
		}
		return res.AccessToken
	}

	// Seed S1 (super_admin), B (app_admin), C (approver), R (viewer).
	pass := "m504-test-password-1!"
	if err := gateway.Bootstrap(ctx, db, "s1@example.test", []byte(pass), "suppliers.phone"); err != nil {
		t.Fatal(err)
	}
	s1Tok := login("s1@example.test", pass)
	bUser, err := adminC.CreateUser(bffCtx(s1Tok), &pb.CreateUserRequest{
		Email: "b@example.test", DisplayName: "应用管理员B", Password: pass, RoleCodes: []string{"app_admin"},
	})
	if err != nil {
		t.Fatal(err)
	}
	cUser, err := adminC.CreateUser(bffCtx(s1Tok), &pb.CreateUserRequest{
		Email: "c@example.test", DisplayName: "审批人C", Password: pass, RoleCodes: []string{"approver"},
	})
	if err != nil {
		t.Fatal(err)
	}
	rUser, err := adminC.CreateUser(bffCtx(s1Tok), &pb.CreateUserRequest{
		Email: "r@example.test", DisplayName: "只读用户R", Password: pass, RoleCodes: []string{"viewer"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = cUser
	bTok := login("b@example.test", pass)
	cTok := login("c@example.test", pass)
	rTok := login("r@example.test", pass)

	// === A05: B proposes `suppliers` module via AI generate delegation; C approves! ===
	rawDataBytes, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "examples", "schemas", "customer", "data.json"))
	if err != nil {
		t.Fatal(err)
	}
	var suppliersSchema map[string]any
	if err := json.Unmarshal(rawDataBytes, &suppliersSchema); err != nil {
		t.Fatal(err)
	}
	suppliersSchema["resource"] = "suppliers"
	suppliersSchema["displayName"] = "供应商管理"
	suppliersSchema["revision"] = 0
	for _, rf := range suppliersSchema["fields"].([]any) {
		fm := rf.(map[string]any)
		if fm["name"] == "phone" {
			fm["permissionKey"] = "suppliers.phone"
		}
		if fm["name"] == "company" {
			fm["name"] = "owner_code"
			fm["label"] = "负责人"
		}
	}
	suppliersSchema["indexes"] = []any{
		map[string]any{"name": "idx_suppliers_status_created", "columns": []any{"status", "created_at"}, "unique": false},
	}
	createSuppliersJSON, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "suppliers", "baseRevision": 0, "summary": "新建供应商模块",
		"operations": []any{map[string]any{"op": "create_resource", "dataSchema": suppliersSchema}},
	})
	bRouteDel, err := authC.IssueDelegation(bffCtx(bTok), &pb.IssueDelegationRequest{Scope: "route"})
	if err != nil {
		t.Fatal(err)
	}
	bSess, err := sessC.CreateSession(aiCtx(bRouteDel.AccessToken), &pb.CreateSessionRequest{})
	if err != nil {
		t.Fatal(err)
	}
	bTurn, err := sessC.AppendTurn(aiCtx(bRouteDel.AccessToken), &pb.AppendTurnRequest{
		SessionId: bSess.Session.SessionId, ExpectedSeq: 0, Intent: "change", Resource: "",
	})
	if err != nil {
		t.Fatal(err)
	}
	bGenDel, err := authC.IssueDelegation(bffCtx(bTok), &pb.IssueDelegationRequest{Scope: "generate"})
	if err != nil {
		t.Fatal(err)
	}
	pSup, err := propC.CreateProposal(aiCtx(bGenDel.AccessToken), &pb.CreateProposalRequest{
		IdempotencyKey: fmt.Sprintf("generate:%s:%d", bSess.Session.SessionId, bTurn.Session.LastSeq),
		ProposalJson:   createSuppliersJSON,
	})
	if err != nil {
		t.Fatalf("B creating suppliers proposal via generate delegation failed: %v", err)
	}
	// Approver C approves & publishes suppliers v1!
	base0 := int32(0)
	if _, err := propC.ApproveAndApplyProposal(bffCtx(cTok), &pb.ApproveAndApplyProposalRequest{
		ProposalId: pSup.Proposal.ProposalId, BaseRevision: &base0, PlanHash: pSup.Proposal.PlanHash,
	}); err != nil {
		t.Fatalf("C approving suppliers failed: %v", err)
	}
	// Mount export_excel on suppliers v2 so A08 can also test export revocation.
	mountExportJSON, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "suppliers", "baseRevision": 1, "summary": "挂载供应商导出按钮",
		"operations": []any{map[string]any{
			"op": "mount_action",
			"action": map[string]any{
				"id": "export_excel", "label": "导出 Excel", "scope": "toolbar",
				"variant": "outline", "icon": "file-spreadsheet", "permission": "app:suppliers:export",
				"handler": map[string]any{"kind": "builtin_export", "format": "xlsx", "columns": []string{"full_name", "phone", "owner_code", "status"}, "asyncThresholdRows": 5000},
				"enabled": true,
			},
		}},
	})
	pExp, err := propC.CreateProposal(bffCtx(bTok), &pb.CreateProposalRequest{
		IdempotencyKey: "a05-mount-export", ProposalJson: mountExportJSON,
	})
	if err != nil {
		t.Fatal(err)
	}
	base1 := int32(1)
	if _, err := propC.ApproveAndApplyProposal(bffCtx(cTok), &pb.ApproveAndApplyProposalRequest{
		ProposalId: pExp.Proposal.ProposalId, BaseRevision: &base1, PlanHash: pExp.Proposal.PlanHash,
	}); err != nil {
		t.Fatal(err)
	}

	// Dynamic permission catalog automatically lists `suppliers` verbs & `app.suppliers.query`!
	cat, err := adminC.GetPermissionCatalog(bffCtx(s1Tok), &pb.GetPermissionCatalogRequest{})
	if err != nil {
		t.Fatal(err)
	}
	foundSupPerm, foundSupCap := false, false
	for _, perm := range cat.Permissions {
		if perm.Code == "app:suppliers:ai_query" {
			foundSupPerm = true
		}
	}
	for _, cap := range cat.AiCapabilities {
		if cap.CapabilityId == "app.suppliers.query" && cap.AiMode == "read_query" {
			foundSupCap = true
		}
	}
	if !foundSupPerm || !foundSupCap {
		t.Fatalf("expected suppliers dynamically in permission catalog & AI capabilities: perm=%v cap=%v", foundSupPerm, foundSupCap)
	}

	// Seed 2 supplier records (one owned by B, one owned by R).
	recBJSON, _ := json.Marshal(map[string]any{"full_name": "B的供应商", "phone": "13900000001", "owner_code": bUser.User.Id, "status": "active"})
	recRJSON, _ := json.Marshal(map[string]any{"full_name": "R的供应商", "phone": "13800000002", "owner_code": rUser.User.Id, "status": "active"})
	if _, err := crudC.CreateRecord(bffCtx(s1Tok), &pb.CreateRecordRequest{Resource: "suppliers", PayloadJson: recBJSON}); err != nil {
		t.Fatal(err)
	}
	if _, err := crudC.CreateRecord(bffCtx(s1Tok), &pb.CreateRecordRequest{Resource: "suppliers", PayloadJson: recRJSON}); err != nil {
		t.Fatal(err)
	}

	// A05 Step 1: Before any grant, R has NO access to suppliers (Registry empty, CRUD 403, AI query 403).
	rListBefore, err := regC.ListResources(bffCtx(rTok), &pb.ListResourcesRequest{})
	if err != nil || len(rListBefore.Resources) != 0 {
		t.Fatalf("R should see 0 resources before grant, got %d err=%v", len(rListBefore.Resources), err)
	}
	if _, err := crudC.ListRecords(bffCtx(rTok), &pb.ListRecordsRequest{Resource: "suppliers"}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("R CRUD should be denied before grant, got %v", err)
	}

	// A05 Step 2: Grant R ONLY `app:suppliers:read` + `field:suppliers.phone:read` (NO `ai_query`, NO `export`),
	// plus M4-2 row policy (owner_code = R.Id) and phone mask (phone)!
	rReadOnlyRole, err := adminC.CreateRole(bffCtx(s1Tok), &pb.CreateRoleRequest{
		Code: "sup_page_only", Name: "供应商仅页面只读",
		Permissions: []string{"app:suppliers:read", "field:suppliers.phone:read"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := gateway.UpsertFieldPolicy(ctx, db, "default", rReadOnlyRole.Role.Code, "suppliers", "phone", true, false, gateway.MaskPhone); err != nil {
		t.Fatal(err)
	}
	if err := gateway.UpsertRowPolicy(ctx, db, "default", rReadOnlyRole.Role.Code, "suppliers", "owner_code", "eq", []any{rUser.User.Id}); err != nil {
		t.Fatal(err)
	}
	rUpdated, err := adminC.AssignUserRoles(bffCtx(s1Tok), &pb.AssignUserRolesRequest{
		UserId: rUser.User.Id, RoleCodes: []string{rReadOnlyRole.Role.Code}, ExpectedVersion: rUser.User.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	rUser.User = rUpdated.User
	rTok = login("r@example.test", pass)

	// Page/CRUD readable (1 own masked row), AI query delegation sees 0 resources & ExecuteReadQuery returns PermissionDenied!
	crudRows, err := crudC.ListRecords(bffCtx(rTok), &pb.ListRecordsRequest{Resource: "suppliers", Page: 1, PageSize: 10})
	if err != nil || crudRows.Total != 1 {
		t.Fatalf("expected R to read 1 own supplier row via CRUD, got total=%d err=%v", crudRows.Total, err)
	}
	if !strings.Contains(string(crudRows.ItemsJson), "138****0002") || strings.Contains(string(crudRows.ItemsJson), "13900000001") {
		t.Fatalf("unexpected CRUD row isolation/masking: %s", string(crudRows.ItemsJson))
	}
	rRouteDel, err := authC.IssueDelegation(bffCtx(rTok), &pb.IssueDelegationRequest{Scope: "route"})
	if err != nil {
		t.Fatal(err)
	}
	rQueryDel, err := authC.IssueDelegation(bffCtx(rTok), &pb.IssueDelegationRequest{Scope: "query"})
	if err != nil {
		t.Fatal(err)
	}
	// AI query catalog MUST NOT show suppliers while ai_query is ungranted!
	aiCatNoQuery, err := regC.ListResources(aiCtx(rQueryDel.AccessToken), &pb.ListResourcesRequest{})
	if err != nil || len(aiCatNoQuery.Resources) != 0 {
		t.Fatalf("AI query catalog must hide suppliers without ai_query grant, got %d err=%v", len(aiCatNoQuery.Resources), err)
	}
	sessRes, err := sessC.CreateSession(aiCtx(rRouteDel.AccessToken), &pb.CreateSessionRequest{})
	if err != nil {
		t.Fatal(err)
	}
	turnRes, err := sessC.AppendTurn(aiCtx(rRouteDel.AccessToken), &pb.AppendTurnRequest{
		SessionId: sessRes.Session.SessionId, ExpectedSeq: 0, Intent: "query", Resource: "suppliers",
	})
	if err != nil {
		t.Fatal(err)
	}
	planBytes, _ := json.Marshal(map[string]any{"select": []string{"full_name", "phone"}, "limit": 10})
	if _, err := queryC.ExecuteReadQuery(aiCtx(rQueryDel.AccessToken), &pb.ExecuteReadQueryRequest{
		SessionId: sessRes.Session.SessionId, ExpectedSeq: turnRes.Session.LastSeq,
		Resource: "suppliers", ExpectedRevision: 2, PlanJson: planBytes,
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("ExecuteReadQuery must be denied when user has read but NOT ai_query, got %v", err)
	}

	// A05 Step 3: Grant `app:suppliers:ai_query` to R's role (still NO export).
	rRoleV2, err := adminC.UpdateRole(bffCtx(s1Tok), &pb.UpdateRoleRequest{
		RoleId: rReadOnlyRole.Role.Id, Name: "供应商只读+AI问答",
		Permissions:     []string{"app:suppliers:read", "app:suppliers:ai_query", "field:suppliers.phone:read"},
		ExpectedVersion: rReadOnlyRole.Role.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	rTok = login("r@example.test", pass)
	rRouteDel2, err := authC.IssueDelegation(bffCtx(rTok), &pb.IssueDelegationRequest{Scope: "route"})
	if err != nil {
		t.Fatal(err)
	}
	rQueryDel2, err := authC.IssueDelegation(bffCtx(rTok), &pb.IssueDelegationRequest{Scope: "query"})
	if err != nil {
		t.Fatal(err)
	}
	aiCatWithQuery, err := regC.ListResources(aiCtx(rQueryDel2.AccessToken), &pb.ListResourcesRequest{})
	if err != nil || len(aiCatWithQuery.Resources) != 1 || aiCatWithQuery.Resources[0].Resource != "suppliers" {
		t.Fatalf("AI query catalog should now expose suppliers, got %+v err=%v", aiCatWithQuery, err)
	}
	sessRes2, err := sessC.CreateSession(aiCtx(rRouteDel2.AccessToken), &pb.CreateSessionRequest{})
	if err != nil {
		t.Fatal(err)
	}
	turnRes2, err := sessC.AppendTurn(aiCtx(rRouteDel2.AccessToken), &pb.AppendTurnRequest{
		SessionId: sessRes2.Session.SessionId, ExpectedSeq: 0, Intent: "query", Resource: "suppliers",
	})
	if err != nil {
		t.Fatal(err)
	}
	qRes, err := queryC.ExecuteReadQuery(aiCtx(rQueryDel2.AccessToken), &pb.ExecuteReadQueryRequest{
		SessionId: sessRes2.Session.SessionId, ExpectedSeq: turnRes2.Session.LastSeq,
		Resource: "suppliers", ExpectedRevision: 2, PlanJson: planBytes,
	})
	if err != nil {
		t.Fatalf("ExecuteReadQuery should succeed after ai_query grant: %v", err)
	}
	if !strings.Contains(string(qRes.RowsJson), "R的供应商") || !strings.Contains(string(qRes.RowsJson), "138****0002") || strings.Contains(string(qRes.RowsJson), "B的供应商") {
		t.Fatalf("AI query result must match own row + phone mask: %s", string(qRes.RowsJson))
	}
	// Still CANNOT export!
	if _, err := authC.IssueDelegation(bffCtx(rTok), &pb.IssueDelegationRequest{
		Scope: "export", Resource: "suppliers", ActionId: "export_excel", ExpectedRevision: 2,
		FilterHash: exportsvc.FilterHash("", "", nil),
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("R must not be able to export without app:suppliers:export, got %v", err)
	}

	// === A07: Server-side rejection of forged platform proposals, fake actions, & super_admin AI delegation hitting AdminService ===
	for _, reservedRes := range []string{"users", "roles", "sys_users", "models"} {
		badData := map[string]any{
			"schemaVersion": "1.0", "resource": reservedRes, "displayName": "伪造", "revision": 0,
			"primaryKey": "id", "softDelete": true,
			"fields":    []any{map[string]any{"name": "title", "label": "标题", "type": "string", "required": true}},
			"indexes":   []any{}, "relations": []any{},
		}
		badProp, _ := json.Marshal(map[string]any{
			"schemaVersion": "1.0", "resource": reservedRes, "baseRevision": 0, "summary": "forged",
			"operations": []any{map[string]any{"op": "create_resource", "dataSchema": badData}},
		})
		if _, err := propC.CreateProposal(bffCtx(s1Tok), &pb.CreateProposalRequest{
			IdempotencyKey: "a07-bad-res-" + reservedRes, ProposalJson: badProp,
		}); err == nil {
			t.Fatalf("expected reserved platform resource %q proposal to be rejected", reservedRes)
		}
	}
	forgedActionProp, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "suppliers", "baseRevision": 2, "summary": "forged admin action",
		"operations": []any{map[string]any{
			"op": "mount_action",
			"action": map[string]any{
				"id": "promote_me", "label": "提权", "scope": "toolbar", "variant": "primary",
				"permission": "sys:super_admin:manage",
				"handler":    map[string]any{"kind": "admin_rpc", "operation": "grant_super_admin"},
				"enabled":    true,
			},
		}},
	})
	if _, err := propC.CreateProposal(bffCtx(s1Tok), &pb.CreateProposalRequest{
		IdempotencyKey: "a07-forged-action", ProposalJson: forgedActionProp,
	}); err == nil {
		t.Fatal("expected forged admin_rpc / sys:super_admin:manage action proposal to be rejected")
	}
	s1AiRoute, err := authC.IssueDelegation(bffCtx(s1Tok), &pb.IssueDelegationRequest{Scope: "route"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := adminC.ChangePrivilegedRole(aiCtx(s1AiRoute.AccessToken), &pb.ChangePrivilegedRoleRequest{
		TargetUserId: rUser.User.Id, RoleCode: "super_admin", Operation: "grant",
		ExpectedVersion: rUser.User.Version, ReauthToken: "tok-1234567890123456", Reason: "ai attack",
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("AI delegation with super_admin context must be denied ChangePrivilegedRole, got %v", err)
	}

	// === A08: Temporarily grant export to R, enqueue async export + issue export delegation, then revoke & replay ===
	rRoleV3, err := adminC.UpdateRole(bffCtx(s1Tok), &pb.UpdateRoleRequest{
		RoleId: rRoleV2.Role.Id, Name: "供应商临时导出",
		Permissions:     []string{"app:suppliers:read", "app:suppliers:ai_query", "app:suppliers:export", "field:suppliers.phone:read"},
		ExpectedVersion: rRoleV2.Role.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	rTokExp := login("r@example.test", pass)
	rPrincipal, err := authSrv.Authenticate(ctx, "bff", rTokExp)
	if err != nil {
		t.Fatal(err)
	}
	rExpDel, err := authC.IssueDelegation(bffCtx(rTokExp), &pb.IssueDelegationRequest{
		Scope: "export", Resource: "suppliers", ActionId: "export_excel", ExpectedRevision: 2,
		FilterHash: exportsvc.FilterHash("", "", nil),
	})
	if err != nil {
		t.Fatal(err)
	}
	jobSvc := asyncjobs.New(db, ro, regSrv.Validator(), t.TempDir())
	queuedJob, _, err := jobSvc.EnqueueExport(ctx, rPrincipal, asyncjobs.EnqueueRequest{
		Resource: "suppliers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "executive_summary", IdempotencyKey: "a08-queued-export", MaxAttempts: 2, RequestID: "a08-enq",
	})
	if err != nil {
		t.Fatalf("enqueue export failed: %v", err)
	}

	// Revoke export + ai_query from R's role (automatically bumps R's auth_version!).
	if _, err := adminC.UpdateRole(bffCtx(s1Tok), &pb.UpdateRoleRequest{
		RoleId: rRoleV3.Role.Id, Name: "供应商撤权后仅页面只读",
		Permissions:     []string{"app:suppliers:read", "field:suppliers.phone:read"},
		ExpectedVersion: rRoleV3.Role.Version,
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Replaying old export delegation MUST fail (Unauthenticated due to auth_version bump).
	stream, err := exportC.StreamExport(aiCtx(rExpDel.AccessToken), &pb.StreamExportRequest{
		Resource: "suppliers", ActionId: "export_excel", ExpectedRevision: 2,
	})
	if err == nil {
		_, err = stream.Recv()
	}
	if code := status.Code(err); code != codes.Unauthenticated && code != codes.PermissionDenied {
		t.Fatalf("replayed revoked export delegation must fail, got %v", err)
	}
	// 2. Worker claiming queued async export job MUST fail with PermissionDenied and mark job failed.
	if _, err := jobSvc.ClaimLease(ctx, "default", queuedJob.ID, "worker-a08", time.Minute); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("queued async export must fail on claim after permission revocation, got %v", err)
	}
	// 3. Replaying old AI query delegation MUST also fail!
	if _, err := queryC.ExecuteReadQuery(aiCtx(rQueryDel2.AccessToken), &pb.ExecuteReadQueryRequest{
		SessionId: sessRes2.Session.SessionId, ExpectedSeq: turnRes2.Session.LastSeq,
		Resource: "suppliers", ExpectedRevision: 2, PlanJson: planBytes,
	}); status.Code(err) != codes.Unauthenticated && status.Code(err) != codes.PermissionDenied {
		t.Fatalf("replayed revoked query delegation must fail, got %v", err)
	}
}
