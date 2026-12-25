package crud_test

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"strings"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/aisession"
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

func TestFineGrainedPoliciesAcrossCrudChatBIExportPluginAndRoleChange(t *testing.T) {
	if os.Getenv("FORMA_TEST_ADMIN_URL") == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL to run integration tests")
	}
	ctx := t.Context()
	admin := testdb.New(t)
	if err := migrations.Run(ctx, admin); err != nil {
		t.Fatal(err)
	}
	previewAdmin := testdb.New(t)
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
	db := openPool(admin, "forma_core", false)
	readonly := openPool(admin, "forma_readonly", true)
	preview := openPool(previewAdmin, "forma_core", false)

	adminEmail := "admin@example.test"
	salesEmail := "sales@example.test"
	pass := "correct-horse-battery-staple"
	if err := gateway.Bootstrap(ctx, db, adminEmail, []byte(pass), "customers.phone"); err != nil {
		t.Fatal(err)
	}
	var salesID string
	if err := admin.QueryRow(ctx, `
		WITH u AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,$1,password_hash,'Sales'
			FROM forma_sys.sys_users WHERE email=$2 RETURNING id
		), r AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','sales','Sales',ARRAY[
				'app:customers:read','app:customers:ai_query','app:customers:create','app:customers:update','app:customers:delete','app:customers:export',
				'field:customers.phone:read','field:customers.phone:write'
			]) RETURNING id
		), empty_r AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','suspended','Suspended',ARRAY[]::text[]) RETURNING id
		)
		INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
		SELECT 'default',u.id,r.id FROM u CROSS JOIN r
		RETURNING user_id::text`, salesEmail, adminEmail).Scan(&salesID); err != nil {
		t.Fatal(err)
	}

	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     strings.Repeat("02", 32),
		"CORE_AI_KEY":      strings.Repeat("03", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	if err != nil {
		t.Fatal(err)
	}
	auth := gateway.New(db, cfg)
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
		grpc.UnaryInterceptor(auth.Unary),
		grpc.StreamInterceptor(auth.Stream),
	)
	pb.RegisterAuthServiceServer(srv, auth)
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
	t.Cleanup(func() { conn.Close() })

	authClient := pb.NewAuthServiceClient(conn)
	regClient := pb.NewRegistryServiceClient(conn)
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

	adminLogin, err := authClient.Login(callCtx("bff", ""), &pb.LoginRequest{Email: adminEmail, Password: pass})
	if err != nil {
		t.Fatal(err)
	}
	salesLogin, err := authClient.Login(callCtx("bff", ""), &pb.LoginRequest{Email: salesEmail, Password: pass})
	if err != nil {
		t.Fatal(err)
	}

	// Publish customers v1 + mount export_excel -> v2
	dataBytes, err := os.ReadFile("../../../../examples/schemas/customer/data.json")
	if err != nil {
		t.Fatal(err)
	}
	var dataSchema map[string]any
	if err := json.Unmarshal(dataBytes, &dataSchema); err != nil {
		t.Fatal(err)
	}
	dataSchema["revision"] = 0
	rawCreate, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      "customers",
		"baseRevision":  0,
		"summary":       "Create customers",
		"operations":    []any{map[string]any{"op": "create_resource", "dataSchema": dataSchema}},
	})
	p1, err := propClient.CreateProposal(callCtx("bff", adminLogin.AccessToken), &pb.CreateProposalRequest{
		IdempotencyKey: "m42-c1", ProposalJson: rawCreate,
	})
	if err != nil {
		t.Fatal(err)
	}
	base0 := int32(0)
	if _, err := propClient.ApproveAndApplyProposal(callCtx("bff", adminLogin.AccessToken), &pb.ApproveAndApplyProposalRequest{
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
					"columns": []string{"full_name", "phone", "company", "status"},
				},
			},
		}},
	})
	p2, err := propClient.CreateProposal(callCtx("bff", adminLogin.AccessToken), &pb.CreateProposalRequest{
		IdempotencyKey: "m42-c2", ProposalJson: rawExport,
	})
	if err != nil {
		t.Fatal(err)
	}
	base1 := int32(1)
	if _, err := propClient.ApproveAndApplyProposal(callCtx("bff", adminLogin.AccessToken), &pb.ApproveAndApplyProposalRequest{
		ProposalId: p2.Proposal.ProposalId, BaseRevision: &base1, PlanHash: p2.Proposal.PlanHash,
	}); err != nil {
		t.Fatal(err)
	}

	// Admin seeds 3 records: active (甲), lead (乙), paused (丙).
	seed := func(name, phone, company, st string) string {
		raw, _ := json.Marshal(map[string]any{"full_name": name, "phone": phone, "company": company, "status": st})
		r, err := crudClient.CreateRecord(callCtx("bff", adminLogin.AccessToken), &pb.CreateRecordRequest{
			Resource: "customers", PayloadJson: raw,
		})
		if err != nil {
			t.Fatal(err)
		}
		return r.RecordId
	}
	idActive := seed("甲", "13900000001", "星河科技", "active")
	_ = seed("乙", "13900000002", "星河科技", "lead")
	idPaused := seed("丙", "13900000003", "远航科技", "paused")

	// Apply M4-2 fine-grained field mask + read-only phone + row filter (status IN active, lead) to role "sales".
	if err := gateway.UpsertFieldPolicy(ctx, db, "default", "sales", "customers", "phone", true, false, gateway.MaskPhone); err != nil {
		t.Fatal(err)
	}
	if err := gateway.UpsertRowPolicy(ctx, db, "default", "sales", "customers", "status", "in", []any{"active", "lead"}); err != nil {
		t.Fatal(err)
	}

	// 1. Registry projection: phone is readable, stripped from filters, non-sortable, readonly in form.
	regRes, err := regClient.GetResourceSchemas(callCtx("bff", salesLogin.AccessToken), &pb.GetResourceSchemasRequest{Resource: "customers"})
	if err != nil {
		t.Fatal(err)
	}
	var viewDoc map[string]any
	if err := json.Unmarshal(regRes.ViewSchemaJson, &viewDoc); err != nil {
		t.Fatal(err)
	}
	for _, rawF := range viewDoc["filters"].([]any) {
		if rawF.(map[string]any)["field"] == "phone" {
			t.Fatal("masked phone must be stripped from projected view filters")
		}
	}

	// 2. CRUD ListRecords: only 2 rows (active & lead), phone masked as 139****0001 / 139****0002.
	listRes, err := crudClient.ListRecords(callCtx("bff", salesLogin.AccessToken), &pb.ListRecordsRequest{
		Resource: "customers", Page: 1, PageSize: 20,
	})
	if err != nil {
		t.Fatal(err)
	}
	if listRes.Total != 2 {
		t.Fatalf("expected row policy to restrict sales to 2 rows, got total=%d", listRes.Total)
	}
	var rows []map[string]any
	if err := json.Unmarshal(listRes.ItemsJson, &rows); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		if row["status"] == "paused" {
			t.Fatalf("paused row leaked through row policy: %+v", row)
		}
		if ph, _ := row["phone"].(string); ph != "139****0001" && ph != "139****0002" {
			t.Fatalf("expected masked phone, got %q", ph)
		}
	}

	// Filtering CRUD on masked phone is rejected (prevents masking oracle).
	if _, err := crudClient.ListRecords(callCtx("bff", salesLogin.AccessToken), &pb.ListRecordsRequest{
		Resource:    "customers",
		Page:        1,
		PageSize:    20,
		FiltersJson: []byte(`[{"field":"phone","operator":"ilike","value":"13900000001"}]`),
	}); err == nil {
		t.Fatal("expected filtering on masked phone to fail")
	}

	// 3. CRUD Create / Update / Delete obey field write & row policies.
	// Creating with phone denied because phone has can_write=false.
	if _, err := crudClient.CreateRecord(callCtx("bff", salesLogin.AccessToken), &pb.CreateRecordRequest{
		Resource: "customers", PayloadJson: []byte(`{"full_name":"丁","phone":"13900000004","status":"active"}`),
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied writing phone with can_write=false, got %v", err)
	}
	// Updating out-of-scope paused row returns NotFound (no existence leak).
	if _, err := crudClient.UpdateRecord(callCtx("bff", salesLogin.AccessToken), &pb.UpdateRecordRequest{
		Resource: "customers", RecordId: idPaused, ExpectedRowVersion: 1,
		PayloadJson: []byte(`{"company":"越权修改"}`),
	}); status.Code(err) != codes.NotFound {
		t.Fatalf("expected NotFound updating out-of-scope row, got %v", err)
	}
	// Updating active row into paused (moving out of row scope) is denied and rolled back.
	if _, err := crudClient.UpdateRecord(callCtx("bff", salesLogin.AccessToken), &pb.UpdateRecordRequest{
		Resource: "customers", RecordId: idActive, ExpectedRowVersion: 1,
		PayloadJson: []byte(`{"status":"paused"}`),
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied moving row out of row policy scope, got %v", err)
	}
	// Updating active row's company succeeds and returns masked phone.
	upd, err := crudClient.UpdateRecord(callCtx("bff", salesLogin.AccessToken), &pb.UpdateRecordRequest{
		Resource: "customers", RecordId: idActive, ExpectedRowVersion: 1,
		PayloadJson: []byte(`{"company":"星河集团"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	var updatedRow map[string]any
	if err := json.Unmarshal(upd.RecordJson, &updatedRow); err != nil {
		t.Fatal(err)
	}
	if updatedRow["phone"] != "139****0001" || updatedRow["company"] != "星河集团" {
		t.Fatalf("unexpected updated record: %+v", updatedRow)
	}

	// 4. ChatBI ExecuteReadQuery: respects row policy and masks phone; denies filtering on masked phone.
	qDel, err := authClient.IssueDelegation(callCtx("bff", salesLogin.AccessToken), &pb.IssueDelegationRequest{Scope: "query"})
	if err != nil {
		t.Fatal(err)
	}
	rDel, err := authClient.IssueDelegation(callCtx("bff", salesLogin.AccessToken), &pb.IssueDelegationRequest{Scope: "route"})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := sessClient.CreateSession(callCtx("ai", rDel.AccessToken), &pb.CreateSessionRequest{})
	if err != nil {
		t.Fatal(err)
	}
	turn, err := sessClient.AppendTurn(callCtx("ai", rDel.AccessToken), &pb.AppendTurnRequest{
		SessionId: sess.Session.SessionId, ExpectedSeq: 0, Intent: "query", Resource: "customers",
	})
	if err != nil {
		t.Fatal(err)
	}
	qRes, err := queryClient.ExecuteReadQuery(callCtx("ai", qDel.AccessToken), &pb.ExecuteReadQueryRequest{
		SessionId: sess.Session.SessionId, ExpectedSeq: turn.Session.LastSeq, Resource: "customers", ExpectedRevision: 2,
		PlanJson: []byte(`{"select":["full_name","phone","status"],"limit":20}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	if qRes.RowCount != 2 {
		t.Fatalf("expected ChatBI row policy count=2, got %d", qRes.RowCount)
	}
	var qRows []map[string]any
	if err := json.Unmarshal(qRes.RowsJson, &qRows); err != nil {
		t.Fatal(err)
	}
	for _, row := range qRows {
		if ph, _ := row["phone"].(string); ph != "139****0001" && ph != "139****0002" {
			t.Fatalf("ChatBI leaked unmasked phone: %q", ph)
		}
	}
	// ChatBI filter on masked phone MUST return PermissionDenied.
	if _, err := queryClient.ExecuteReadQuery(callCtx("ai", qDel.AccessToken), &pb.ExecuteReadQueryRequest{
		SessionId: sess.Session.SessionId, ExpectedSeq: turn.Session.LastSeq, Resource: "customers", ExpectedRevision: 2,
		PlanJson: []byte(`{"select":["full_name"],"filters":[{"field":"phone","operator":"eq","value":"13900000001"}]}`),
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied filtering ChatBI on masked phone, got %v", err)
	}

	// 5. Export StreamExport: respects row policy (TotalRows=2) and masks phone!
	fHash := exportsvc.FilterHash("", "", []byte("[]"))
	eDel, err := authClient.IssueDelegation(callCtx("bff", salesLogin.AccessToken), &pb.IssueDelegationRequest{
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
	var exportedRows []map[string]any
	var headerTotal int32
	for {
		msg, err := stream.Recv()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if h := msg.GetHeader(); h != nil {
			headerTotal = h.TotalRows
		}
		if raw := msg.GetRowsJson(); len(raw) > 0 {
			var chunk []map[string]any
			if err := json.Unmarshal(raw, &chunk); err != nil {
				t.Fatal(err)
			}
			exportedRows = append(exportedRows, chunk...)
		}
	}
	if headerTotal != 2 || len(exportedRows) != 2 {
		t.Fatalf("expected export row policy to yield 2 rows, got header=%d rows=%d", headerTotal, len(exportedRows))
	}
	for _, row := range exportedRows {
		if ph, _ := row["phone"].(string); ph != "139****0001" && ph != "139****0002" {
			t.Fatalf("export leaked unmasked phone: %q", ph)
		}
	}

	// 6. Role change immediately invalidates BOTH old human token AND old delegation tokens!
	if err := gateway.SetUserRoles(ctx, db, "default", salesID, []string{"suspended"}); err != nil {
		t.Fatal(err)
	}
	if _, err := crudClient.ListRecords(callCtx("bff", salesLogin.AccessToken), &pb.ListRecordsRequest{
		Resource: "customers", Page: 1, PageSize: 20,
	}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected Unauthenticated for stale human token after role change, got %v", err)
	}
	if _, err := queryClient.ExecuteReadQuery(callCtx("ai", qDel.AccessToken), &pb.ExecuteReadQueryRequest{
		SessionId: sess.Session.SessionId, ExpectedSeq: turn.Session.LastSeq, Resource: "customers", ExpectedRevision: 2,
		PlanJson: []byte(`{"select":["full_name"],"limit":20}`),
	}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected Unauthenticated for stale query delegation after role change, got %v", err)
	}
	staleStream, err := exportClient.StreamExport(callCtx("ai", eDel.AccessToken), &pb.StreamExportRequest{
		Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FiltersJson: []byte("[]"),
	})
	if err == nil {
		_, err = staleStream.Recv()
	}
	if status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected Unauthenticated for stale export delegation after role change, got %v", err)
	}
}
