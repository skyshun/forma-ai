package crud_test

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/adminsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/aisession"
	"github.com/forma-ai/forma/services/core-engine/internal/crud"
	"github.com/forma-ai/forma/services/core-engine/internal/exportsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/plugins"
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

// TestM509PolicyEditCrossChannelReconciliation verifies M5-09 end-to-end:
// field read/write, masking, and structured row scope (eq/neq/in + $current_user_id)
// configured strictly via AdminService.ReplaceRolePolicies reconcile identically across
// CRUD List/Write, ChatBI ExecuteReadQuery, Export StreamExport, and backend Plugin Invoke.
func TestM509PolicyEditCrossChannelReconciliation(t *testing.T) {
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
	readonly := openPool(adminConn, "forma_readonly", true)
	preview := openPool(previewConn, "forma_core", false)

	s1Email := "s1-m509@example.test"
	s1Pass := "super-admin-m509-pass!"
	if err := gateway.Bootstrap(ctx, db, s1Email, []byte(s1Pass), "customers.phone"); err != nil {
		t.Fatal(err)
	}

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
	catalog, err := registry.New(db, nil)
	if err != nil {
		t.Fatal(err)
	}
	validator := catalog.Validator()
	propSvc, err := proposal.New(db, preview, nil, validator)
	if err != nil {
		t.Fatal(err)
	}

	srv := grpc.NewServer(
		grpc.UnaryInterceptor(authSrv.Unary),
		grpc.StreamInterceptor(authSrv.Stream),
	)
	pb.RegisterAuthServiceServer(srv, authSrv)
	pb.RegisterAdminServiceServer(srv, adminsvc.New(db))
	pb.RegisterRegistryServiceServer(srv, catalog)
	pb.RegisterProposalServiceServer(srv, propSvc)
	pb.RegisterCrudServiceServer(srv, crud.New(db, validator))
	pb.RegisterAiSessionServiceServer(srv, aisession.New(db))
	pb.RegisterQueryServiceServer(srv, readquery.New(db, readonly, validator))
	pb.RegisterExportServiceServer(srv, exportsvc.New(db, readonly, validator))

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

	authClient := pb.NewAuthServiceClient(conn)
	adminClient := pb.NewAdminServiceClient(conn)
	propClient := pb.NewProposalServiceClient(conn)
	crudClient := pb.NewCrudServiceClient(conn)
	sessClient := pb.NewAiSessionServiceClient(conn)
	queryClient := pb.NewQueryServiceClient(conn)
	exportClient := pb.NewExportServiceClient(conn)

	callCtx := func(service, token string) context.Context {
		key := keys["CORE_BFF_KEY"]
		if service == "ai" {
			key = keys["CORE_AI_KEY"]
		}
		md := metadata.Pairs("x-forma-service", service, "x-forma-service-key", key)
		if token != "" {
			md.Set("authorization", "Bearer "+token)
		}
		return metadata.NewOutgoingContext(ctx, md)
	}

	login := func(email, password string) *pb.LoginResponse {
		res, err := authClient.Login(callCtx("bff", ""), &pb.LoginRequest{Email: email, Password: password})
		if err != nil {
			t.Fatalf("login %s failed: %v", email, err)
		}
		return res
	}
	principalFor := func(token string) gateway.Principal {
		p, err := authSrv.Authenticate(ctx, "bff", token)
		if err != nil {
			t.Fatalf("authenticate failed: %v", err)
		}
		return p
	}

	s1Login := login(s1Email, s1Pass)

	// 1. Publish `customers` with an `owner_id` field + mount `export_excel` action (only full_name, phone, status).
	dataBytes, err := os.ReadFile("../../../../examples/schemas/customer/data.json")
	if err != nil {
		t.Fatal(err)
	}
	var dataSchema map[string]any
	if err := json.Unmarshal(dataBytes, &dataSchema); err != nil {
		t.Fatal(err)
	}
	dataSchema["revision"] = 0
	fieldsSlice := dataSchema["fields"].([]any)
	fieldsSlice = append(fieldsSlice, map[string]any{
		"name":       "owner_id",
		"label":      "负责人",
		"type":       "text",
		"validation": map[string]any{"required": false},
	})
	dataSchema["fields"] = fieldsSlice

	rawCreate, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      "customers",
		"baseRevision":  0,
		"summary":       "Create customers for M5-09",
		"operations":    []any{map[string]any{"op": "create_resource", "dataSchema": dataSchema}},
	})
	p1, err := propClient.CreateProposal(callCtx("bff", s1Login.AccessToken), &pb.CreateProposalRequest{
		IdempotencyKey: "m509-c1", ProposalJson: rawCreate,
	})
	if err != nil {
		t.Fatal(err)
	}
	base0 := int32(0)
	if _, err := propClient.ApproveAndApplyProposal(callCtx("bff", s1Login.AccessToken), &pb.ApproveAndApplyProposalRequest{
		ProposalId: p1.Proposal.ProposalId, BaseRevision: &base0, PlanHash: p1.Proposal.PlanHash,
	}); err != nil {
		t.Fatal(err)
	}

	rawExport, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      "customers",
		"baseRevision":  1,
		"summary":       "Mount export_excel",
		"operations": []any{map[string]any{
			"op": "mount_action",
			"action": map[string]any{
				"id": "export_excel", "label": "导出 Excel", "scope": "toolbar", "variant": "outline",
				"permission": "app:customers:export",
				"handler": map[string]any{
					"kind": "builtin_export", "format": "xlsx",
					"columns": []string{"full_name", "phone", "status"},
				},
			},
		}},
	})
	p2, err := propClient.CreateProposal(callCtx("bff", s1Login.AccessToken), &pb.CreateProposalRequest{
		IdempotencyKey: "m509-c2", ProposalJson: rawExport,
	})
	if err != nil {
		t.Fatal(err)
	}
	base1 := int32(1)
	if _, err := propClient.ApproveAndApplyProposal(callCtx("bff", s1Login.AccessToken), &pb.ApproveAndApplyProposalRequest{
		ProposalId: p2.Proposal.ProposalId, BaseRevision: &base1, PlanHash: p2.Proposal.PlanHash,
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Register & enable real backend plugin `customer-sync@1.0.0`.
	manifestRaw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "examples", "plugins", "customer-sync", "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest plugins.Manifest
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		t.Fatal(err)
	}
	pluginSvc := plugins.New(
		db,
		readonly,
		validator,
		plugins.WorkerRunner{RootDir: filepath.Join("..", "..", "..", "..", "examples", "plugins")},
		plugins.OutboundPolicy{AllowLoopbackForTest: true},
	)
	s1Principal := principalFor(s1Login.AccessToken)
	if _, err := pluginSvc.Register(ctx, s1Principal, manifest, map[string]any{
		"tagPrefix": "m509", "apiTokenRef": "CRM_SYNC_TOKEN",
	}, "m509-reg-plugin"); err != nil {
		t.Fatal(err)
	}
	if err := pluginSvc.SetStatus(ctx, s1Principal, "customer-sync", "1.0.0", "enabled", "m509-en-plugin"); err != nil {
		t.Fatal(err)
	}

	// 3. Create role `field_ops` and user `u1` via AdminService.
	roleResp, err := adminClient.CreateRole(callCtx("bff", s1Login.AccessToken), &pb.CreateRoleRequest{
		Code: "field_ops",
		Name: "业务专员",
		Permissions: []string{
			"app:customers:read", "app:customers:ai_query", "app:customers:create", "app:customers:update", "app:customers:export",
			"field:customers.phone:read", "field:customers.phone:write",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	role := roleResp.Role

	u1Pass := "u1-m509-secret-pass!"
	u1Created, err := adminClient.CreateUser(callCtx("bff", s1Login.AccessToken), &pb.CreateUserRequest{
		Email: "u1-m509@example.test", DisplayName: "专员一", Password: u1Pass, RoleCodes: []string{role.Code},
	})
	if err != nil {
		t.Fatal(err)
	}
	u1ID := u1Created.User.Id
	u1OldLogin := login("u1-m509@example.test", u1Pass)

	// 4. Seed 4 customer records via super_admin (customers.status enum: lead, active, paused, churned).
	seedRecords := []map[string]any{
		{"full_name": "Alpha", "phone": "13911110001", "company": "Secret-A", "status": "active", "owner_id": u1ID},
		{"full_name": "Beta", "phone": "13922220002", "company": "Secret-B", "status": "lead", "owner_id": u1ID},
		{"full_name": "Gamma", "phone": "13933330003", "company": "Secret-C", "status": "churned", "owner_id": u1ID},
		{"full_name": "Other", "phone": "13944440004", "company": "Secret-D", "status": "active", "owner_id": "other-owner"},
	}
	createdIDs := make([]string, 0, len(seedRecords))
	for _, rec := range seedRecords {
		b, _ := json.Marshal(rec)
		res, err := crudClient.CreateRecord(callCtx("bff", s1Login.AccessToken), &pb.CreateRecordRequest{
			Resource: "customers", PayloadJson: b,
		})
		if err != nil {
			t.Fatalf("seed record failed: %v", err)
		}
		var out map[string]any
		_ = json.Unmarshal(res.RecordJson, &out)
		createdIDs = append(createdIDs, out["id"].(string))
	}

	// Helper to reconcile all 4 channels (CRUD List, ChatBI Query, Export Stream, Plugin Invoke) for user u1.
	assertAllFourChannels := func(token string, expectedNames, expectedPhones []string, expectCompanyHidden bool, expectedCompanyVal string) {
		t.Helper()
		slices.Sort(expectedNames)
		slices.Sort(expectedPhones)

		// Channel 1: CRUD ListRecords
		listRes, err := crudClient.ListRecords(callCtx("bff", token), &pb.ListRecordsRequest{
			Resource: "customers", Page: 1, PageSize: 20,
		})
		if err != nil {
			t.Fatalf("CRUD ListRecords failed: %v", err)
		}
		var crudRows []map[string]any
		if err := json.Unmarshal(listRes.ItemsJson, &crudRows); err != nil {
			t.Fatalf("unmarshal CRUD ItemsJson failed: %v", err)
		}
		var crudNames, crudPhones []string
		for _, row := range crudRows {
			crudNames = append(crudNames, row["full_name"].(string))
			crudPhones = append(crudPhones, row["phone"].(string))
			if expectCompanyHidden {
				if _, exists := row["company"]; exists {
					t.Fatalf("CRUD leaked hidden field company: %+v", row)
				}
			} else if gotComp, _ := row["company"].(string); gotComp != expectedCompanyVal {
				t.Fatalf("CRUD company mismatch: got %q want %q", gotComp, expectedCompanyVal)
			}
		}
		slices.Sort(crudNames)
		slices.Sort(crudPhones)
		if !slices.Equal(crudNames, expectedNames) || !slices.Equal(crudPhones, expectedPhones) {
			t.Fatalf("CRUD mismatch: names=%v (want %v), phones=%v (want %v)", crudNames, expectedNames, crudPhones, expectedPhones)
		}

		// Channel 2: ChatBI ExecuteReadQuery
		routeDel, err := authClient.IssueDelegation(callCtx("bff", token), &pb.IssueDelegationRequest{Scope: "route"})
		if err != nil {
			t.Fatal(err)
		}
		qDel, err := authClient.IssueDelegation(callCtx("bff", token), &pb.IssueDelegationRequest{Scope: "query"})
		if err != nil {
			t.Fatal(err)
		}
		sess, err := sessClient.CreateSession(callCtx("ai", routeDel.AccessToken), &pb.CreateSessionRequest{})
		if err != nil {
			t.Fatal(err)
		}
		turn, err := sessClient.AppendTurn(callCtx("ai", routeDel.AccessToken), &pb.AppendTurnRequest{
			SessionId: sess.Session.SessionId, ExpectedSeq: 0, Intent: "query", Resource: "customers",
		})
		if err != nil {
			t.Fatal(err)
		}
		selectCols := []string{"full_name", "phone"}
		if !expectCompanyHidden {
			selectCols = append(selectCols, "company")
		}
		planBytes, _ := json.Marshal(map[string]any{"select": selectCols, "limit": 20})
		qRes, err := queryClient.ExecuteReadQuery(callCtx("ai", qDel.AccessToken), &pb.ExecuteReadQueryRequest{
			SessionId: sess.Session.SessionId, ExpectedSeq: turn.Session.LastSeq,
			Resource: "customers", ExpectedRevision: 2, PlanJson: planBytes,
		})
		if err != nil {
			t.Fatalf("ChatBI ExecuteReadQuery failed: %v", err)
		}
		var qRows []map[string]any
		if err := json.Unmarshal(qRes.RowsJson, &qRows); err != nil {
			t.Fatalf("unmarshal ChatBI RowsJson failed: %v", err)
		}
		var qNames, qPhones []string
		for _, row := range qRows {
			qNames = append(qNames, row["full_name"].(string))
			qPhones = append(qPhones, row["phone"].(string))
			if !expectCompanyHidden {
				if gotComp, _ := row["company"].(string); gotComp != expectedCompanyVal {
					t.Fatalf("ChatBI company mismatch: got %q want %q", gotComp, expectedCompanyVal)
				}
			}
		}
		slices.Sort(qNames)
		slices.Sort(qPhones)
		if !slices.Equal(qNames, expectedNames) || !slices.Equal(qPhones, expectedPhones) {
			t.Fatalf("ChatBI mismatch: names=%v (want %v), phones=%v (want %v)", qNames, expectedNames, qPhones, expectedPhones)
		}
		// Masked phone cannot be filtered via ChatBI (anti-oracle).
		if _, err := queryClient.ExecuteReadQuery(callCtx("ai", qDel.AccessToken), &pb.ExecuteReadQueryRequest{
			SessionId: sess.Session.SessionId, ExpectedSeq: turn.Session.LastSeq,
			Resource: "customers", ExpectedRevision: 2,
			PlanJson: []byte(`{"select":["full_name"],"filters":[{"field":"phone","operator":"eq","value":"13911110001"}],"limit":20}`),
		}); status.Code(err) != codes.PermissionDenied {
			t.Fatalf("ChatBI must reject filtering on masked phone, got %v", err)
		}
		if expectCompanyHidden {
			if _, err := queryClient.ExecuteReadQuery(callCtx("ai", qDel.AccessToken), &pb.ExecuteReadQueryRequest{
				SessionId: sess.Session.SessionId, ExpectedSeq: turn.Session.LastSeq,
				Resource: "customers", ExpectedRevision: 2,
				PlanJson: []byte(`{"select":["company"],"limit":20}`),
			}); status.Code(err) != codes.PermissionDenied && status.Code(err) != codes.InvalidArgument {
				t.Fatalf("ChatBI must reject selecting hidden field company, got %v", err)
			}
		}

		// Channel 3: Export StreamExport
		fHash := exportsvc.FilterHash("", "", []byte("[]"))
		eDel, err := authClient.IssueDelegation(callCtx("bff", token), &pb.IssueDelegationRequest{
			Scope: "export", Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FilterHash: fHash,
		})
		if err != nil {
			t.Fatal(err)
		}
		stream, err := exportClient.StreamExport(callCtx("ai", eDel.AccessToken), &pb.StreamExportRequest{
			Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FiltersJson: []byte("[]"),
		})
		if err != nil {
			t.Fatal(err)
		}
		var expNames, expPhones []string
		for {
			msg, err := stream.Recv()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatalf("StreamExport recv failed: %v", err)
			}
			if raw := msg.GetRowsJson(); len(raw) > 0 {
				var chunk []map[string]any
				_ = json.Unmarshal(raw, &chunk)
				for _, row := range chunk {
					expNames = append(expNames, row["full_name"].(string))
					expPhones = append(expPhones, row["phone"].(string))
				}
			}
		}
		slices.Sort(expNames)
		slices.Sort(expPhones)
		if !slices.Equal(expNames, expectedNames) || !slices.Equal(expPhones, expectedPhones) {
			t.Fatalf("Export mismatch: names=%v (want %v), phones=%v (want %v)", expNames, expectedNames, expPhones, expectedPhones)
		}

		// Channel 4: Backend Plugin Invoke (real customer-sync worker)
		u1P := principalFor(token)
		plugRes, err := pluginSvc.Invoke(ctx, u1P, plugins.InvokeRequest{
			PluginKey: "customer-sync", Version: "1.0.0", Resource: "customers", ActionID: "sync", RequestID: "m509-plug",
		})
		if err != nil {
			t.Fatalf("Plugin Invoke failed: %v", err)
		}
		if plugRes.RecordCount != len(expectedNames) {
			t.Fatalf("Plugin RecordCount=%d, want %d", plugRes.RecordCount, len(expectedNames))
		}
		rawPlugPhones, _ := plugRes.Output["phones"].([]any)
		var plugPhones []string
		for _, p := range rawPlugPhones {
			plugPhones = append(plugPhones, p.(string))
		}
		slices.Sort(plugPhones)
		if !slices.Equal(plugPhones, expectedPhones) {
			t.Fatalf("Plugin phones mismatch: got %v, want %v", plugPhones, expectedPhones)
		}
	}

	// Phase 1: Configure policies via AdminService.ReplaceRolePolicies
	// phone -> masked(phone), read-only; company -> hidden; rows -> owner_id == $current_user_id AND status in ["active", "lead"].
	polV1, err := adminClient.ReplaceRolePolicies(callCtx("bff", s1Login.AccessToken), &pb.ReplaceRolePoliciesRequest{
		RoleId:   role.Id,
		Resource: "customers",
		FieldPolicies: []*pb.RoleFieldPolicy{
			{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "phone"},
			{FieldName: "company", CanRead: false, CanWrite: false, MaskStrategy: "none"},
		},
		RowPolicies: []*pb.RoleRowPolicy{
			{FieldName: "owner_id", Operator: "eq", ValuesJson: `["$current_user_id"]`},
			{FieldName: "status", Operator: "in", ValuesJson: `["active","lead"]`},
		},
		ExpectedVersion: role.Version,
	})
	if err != nil {
		t.Fatalf("ReplaceRolePolicies v1 failed: %v", err)
	}

	// Old u1 JWT must be invalidated immediately after policy update.
	if _, err := crudClient.ListRecords(callCtx("bff", u1OldLogin.AccessToken), &pb.ListRecordsRequest{
		Resource: "customers", Page: 1, PageSize: 20,
	}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected old u1 token Unauthenticated after ReplaceRolePolicies, got %v", err)
	}

	// Re-login and verify all 4 channels return identical records & masking.
	u1Login1 := login("u1-m509@example.test", u1Pass)
	assertAllFourChannels(
		u1Login1.AccessToken,
		[]string{"Alpha", "Beta"},
		[]string{"139****0001", "139****0002"},
		true,
		"",
	)

	// Verify CRUD write enforcement matches field can_write=false and row scope:
	if _, err := crudClient.UpdateRecord(callCtx("bff", u1Login1.AccessToken), &pb.UpdateRecordRequest{
		Resource: "customers", RecordId: createdIDs[0], ExpectedRowVersion: 1, PayloadJson: []byte(`{"phone":"13999999999"}`),
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied writing read-only masked phone, got %v", err)
	}
	if _, err := crudClient.CreateRecord(callCtx("bff", u1Login1.AccessToken), &pb.CreateRecordRequest{
		Resource: "customers", PayloadJson: []byte(`{"full_name":"OutOfScope","phone":"13955550005","status":"active","owner_id":"other-owner"}`),
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied creating record outside $current_user_id row policy, got %v", err)
	}

	// Phase 2: Update policies via AdminService.ReplaceRolePolicies -> phone mask `last4`, company `full`, status `neq "active"`.
	if _, err := adminClient.ReplaceRolePolicies(callCtx("bff", s1Login.AccessToken), &pb.ReplaceRolePoliciesRequest{
		RoleId:   role.Id,
		Resource: "customers",
		FieldPolicies: []*pb.RoleFieldPolicy{
			{FieldName: "phone", CanRead: true, CanWrite: false, MaskStrategy: "last4"},
			{FieldName: "company", CanRead: true, CanWrite: false, MaskStrategy: "full"},
		},
		RowPolicies: []*pb.RoleRowPolicy{
			{FieldName: "owner_id", Operator: "eq", ValuesJson: `["$current_user_id"]`},
			{FieldName: "status", Operator: "neq", ValuesJson: `["active"]`},
		},
		ExpectedVersion: polV1.Role.Version,
	}); err != nil {
		t.Fatalf("ReplaceRolePolicies v2 failed: %v", err)
	}

	// Token from Phase 1 must be invalidated immediately, and Phase 2 re-login reconciles across all 4 channels!
	if _, err := crudClient.ListRecords(callCtx("bff", u1Login1.AccessToken), &pb.ListRecordsRequest{
		Resource: "customers", Page: 1, PageSize: 20,
	}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected phase-1 token Unauthenticated after phase-2 policy update, got %v", err)
	}
	u1Login2 := login("u1-m509@example.test", u1Pass)
	assertAllFourChannels(
		u1Login2.AccessToken,
		[]string{"Beta", "Gamma"},
		[]string{"****0002", "****0003"},
		false,
		"****",
	)
}
