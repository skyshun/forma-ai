package readquery_test

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/aisession"
	"github.com/forma-ai/forma/services/core-engine/internal/crud"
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
	"google.golang.org/grpc/test/bufconn"
)

type fixture struct {
	t         *testing.T
	ctx       context.Context
	admin     *pgx.Conn
	readonly  *pgxpool.Pool
	auth      pb.AuthServiceClient
	proposals pb.ProposalServiceClient
	crud      pb.CrudServiceClient
	sessions  pb.AiSessionServiceClient
	queries   pb.QueryServiceClient
	bffKey    string
	aiKey     string
}

func (f *fixture) check(err error) {
	f.t.Helper()
	if err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) expect(err error, code codes.Code) {
	f.t.Helper()
	if status.Code(err) != code {
		f.t.Fatalf("expected %s, got %v", code, err)
	}
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	t.Cleanup(cancel)
	f := &fixture{
		t:      t,
		ctx:    ctx,
		admin:  testdb.New(t),
		bffKey: strings.Repeat("02", 32),
		aiKey:  strings.Repeat("03", 32),
	}
	f.check(migrations.Run(ctx, f.admin))

	openPool := func(admin *pgx.Conn, role string, ro bool) *pgxpool.Pool {
		cfg, err := pgxpool.ParseConfig(admin.Config().ConnString())
		f.check(err)
		cfg.ConnConfig.Database = admin.Config().Database
		cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			stmt := "SET ROLE " + role
			if ro {
				stmt += "; SET default_transaction_read_only = on; SET statement_timeout = '5s'"
			}
			_, err := c.Exec(ctx, stmt)
			return err
		}
		db, err := pgxpool.NewWithConfig(ctx, cfg)
		f.check(err)
		t.Cleanup(db.Close)
		return db
	}

	db := openPool(f.admin, "forma_core", false)
	sandbox := openPool(testdb.New(t), "forma_core", false)
	ro := openPool(f.admin, "forma_readonly", true)
	f.readonly = ro

	catalog, err := registry.New(db, nil)
	f.check(err)
	v := catalog.Validator()
	plans, err := proposal.New(db, sandbox, nil, v)
	f.check(err)

	const email, password = "admin@example.test", "readquery integration password"
	f.check(gateway.Bootstrap(ctx, db, email, []byte(password), "customers.phone"))
	_, err = f.admin.Exec(ctx, `
		WITH reader AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,'reader@example.test',password_hash,'Reader'
			FROM forma_sys.sys_users WHERE email='admin@example.test' RETURNING id
		), role_row AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','reader','Reader',ARRAY['app:customers:read','app:customers:ai_query','app:orders:read','app:orders:ai_query']) RETURNING id
		)
		INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
		SELECT 'default',reader.id,role_row.id FROM reader CROSS JOIN role_row`)
	f.check(err)

	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     f.bffKey,
		"CORE_AI_KEY":      f.aiKey,
	}
	cfg, err := gateway.LoadConfig(func(key string) string { return keys[key] })
	f.check(err)
	authServer := gateway.New(db, cfg)

	lis := bufconn.Listen(1 << 20)
	t.Cleanup(func() { _ = lis.Close() })
	srv := grpc.NewServer(grpc.UnaryInterceptor(authServer.Unary))
	pb.RegisterAuthServiceServer(srv, authServer)
	pb.RegisterRegistryServiceServer(srv, catalog)
	pb.RegisterProposalServiceServer(srv, plans)
	pb.RegisterCrudServiceServer(srv, crud.New(db, v))
	pb.RegisterAiSessionServiceServer(srv, aisession.New(db))
	pb.RegisterQueryServiceServer(srv, readquery.New(db, ro, v))
	go func() { _ = srv.Serve(lis) }()
	t.Cleanup(srv.Stop)

	conn, err := grpc.NewClient("passthrough:///bufnet",
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return lis.Dial() }),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	f.check(err)
	t.Cleanup(func() { _ = conn.Close() })

	f.auth = pb.NewAuthServiceClient(conn)
	f.proposals = pb.NewProposalServiceClient(conn)
	f.crud = pb.NewCrudServiceClient(conn)
	f.sessions = pb.NewAiSessionServiceClient(conn)
	f.queries = pb.NewQueryServiceClient(conn)
	return f
}

func (f *fixture) login(email string) context.Context {
	bff := metadata.NewOutgoingContext(f.ctx, metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", f.bffKey))
	res, err := f.auth.Login(bff, &pb.LoginRequest{Email: email, Password: "readquery integration password"})
	f.check(err)
	return metadata.NewOutgoingContext(f.ctx, metadata.Pairs(
		"x-forma-service", "bff",
		"x-forma-service-key", f.bffKey,
		"authorization", "Bearer "+res.AccessToken,
	))
}

func (f *fixture) delegate(human context.Context, scope, reqID string) context.Context {
	res, err := f.auth.IssueDelegation(human, &pb.IssueDelegationRequest{Scope: scope})
	f.check(err)
	return metadata.NewOutgoingContext(f.ctx, metadata.Pairs(
		"x-forma-service", "ai",
		"x-forma-service-key", f.aiKey,
		"authorization", "Bearer "+res.AccessToken,
		"x-request-id", reqID,
	))
}

func (f *fixture) publishResource(human context.Context, exampleDir, resource string) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "examples", "schemas", exampleDir, "data.json"))
	f.check(err)
	var data map[string]any
	f.check(json.Unmarshal(raw, &data))
	data["revision"] = 0
	input, err := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      resource,
		"baseRevision":  0,
		"summary":       "create " + resource,
		"operations":    []any{map[string]any{"op": "create_resource", "dataSchema": data}},
	})
	f.check(err)
	prop, err := f.proposals.CreateProposal(human, &pb.CreateProposalRequest{
		ProposalJson:   input,
		IdempotencyKey: "init-" + resource,
	})
	f.check(err)
	base := int32(0)
	_, err = f.proposals.ApproveAndApplyProposal(human, &pb.ApproveAndApplyProposalRequest{
		ProposalId:   prop.Proposal.ProposalId,
		BaseRevision: &base,
		PlanHash:     prop.Proposal.PlanHash,
	})
	f.check(err)
}

func (f *fixture) routeQueryTurn(human context.Context, resource string) string {
	routeCtx := f.delegate(human, "route", "m33-route-turn")
	created, err := f.sessions.CreateSession(routeCtx, &pb.CreateSessionRequest{})
	f.check(err)
	_, err = f.sessions.AppendTurn(routeCtx, &pb.AppendTurnRequest{
		SessionId:   created.Session.SessionId,
		ExpectedSeq: 0,
		Intent:      "query",
		Resource:    resource,
	})
	f.check(err)
	return created.Session.SessionId
}

func TestReadQueryIntegration(t *testing.T) {
	f := newFixture(t)
	admin := f.login("admin@example.test")
	reader := f.login("reader@example.test")

	f.publishResource(admin, "customer", "customers")
	f.publishResource(admin, "order", "orders")

	// Verify forma_readonly cannot write or read forma_sys.
	if _, err := f.readonly.Exec(f.ctx, `SELECT count(*) FROM forma_sys.sys_users`); err == nil {
		t.Fatal("forma_readonly must not read forma_sys")
	}
	if _, err := f.readonly.Exec(f.ctx, `DELETE FROM app_data.customers`); err == nil {
		t.Fatal("forma_readonly must not write app_data")
	}

	// Seed deterministic customers (including one soft-deleted row).
	createRow := func(resource string, payload map[string]any) string {
		b, err := json.Marshal(payload)
		f.check(err)
		res, err := f.crud.CreateRecord(admin, &pb.CreateRecordRequest{Resource: resource, PayloadJson: b})
		f.check(err)
		return res.RecordId
	}
	createRow("customers", map[string]any{"full_name": "甲", "phone": "13900000001", "company": "星河科技", "status": "active"})
	deletedID := createRow("customers", map[string]any{"full_name": "乙", "phone": "13900000002", "company": "星河科技", "status": "active"})
	createRow("customers", map[string]any{"full_name": "丙", "phone": "13900000003", "status": "lead"})
	createRow("customers", map[string]any{"full_name": "丁", "phone": "13900000004", "company": "星河科技", "status": "paused"})
	_, err := f.crud.DeleteRecord(admin, &pb.DeleteRecordRequest{Resource: "customers", RecordId: deletedID, ExpectedRowVersion: 1})
	f.check(err)

	// Seed deterministic orders (including one soft-deleted row).
	createRow("orders", map[string]any{"order_no": "ORD-001", "amount": "1200.50", "status": "paid", "order_date": "2026-12-01"})
	createRow("orders", map[string]any{"order_no": "ORD-002", "amount": "800.25", "status": "paid", "order_date": "2026-12-05"})
	createRow("orders", map[string]any{"order_no": "ORD-003", "amount": "500.00", "status": "pending", "order_date": "2026-12-10"})
	delOrder := createRow("orders", map[string]any{"order_no": "ORD-004", "amount": "999.99", "status": "paid", "order_date": "2026-12-12"})
	_, err = f.crud.DeleteRecord(admin, &pb.DeleteRecordRequest{Resource: "orders", RecordId: delOrder, ExpectedRowVersion: 1})
	f.check(err)

	// 1. Grouped count by status on customers (excludes soft-deleted 乙).
	custSession := f.routeQueryTurn(admin, "customers")
	adminQuery := f.delegate(admin, "query", "m33-cust-group")
	groupRes, err := f.queries.ExecuteReadQuery(adminQuery, &pb.ExecuteReadQueryRequest{
		Resource:         "customers",
		ExpectedRevision: 1,
		SessionId:        custSession,
		ExpectedSeq:      2,
		PlanJson:         []byte(`{"groupBy":["status"],"metrics":[{"op":"count","field":"*","alias":"cnt","label":"人数"}],"sort":[{"field":"status","direction":"asc"}]}`),
	})
	f.check(err)
	if groupRes.RowCount != 3 || groupRes.Truncated {
		t.Fatalf("unexpected group result: %+v", groupRes)
	}
	var grouped []map[string]any
	f.check(json.Unmarshal(groupRes.RowsJson, &grouped))
	if grouped[0]["status"] != "active" || grouped[0]["cnt"] != float64(1) ||
		grouped[1]["status"] != "lead" || grouped[1]["cnt"] != float64(1) ||
		grouped[2]["status"] != "paused" || grouped[2]["cnt"] != float64(1) {
		t.Fatalf("unexpected customer status counts: %+v", grouped)
	}

	// 2. Scalar metric aggregation on paid orders (exact decimal sum & avg).
	ordSession := f.routeQueryTurn(admin, "orders")
	metricRes, err := f.queries.ExecuteReadQuery(f.delegate(admin, "query", "m33-ord-metric"), &pb.ExecuteReadQueryRequest{
		Resource:         "orders",
		ExpectedRevision: 1,
		SessionId:        ordSession,
		ExpectedSeq:      2,
		PlanJson: []byte(`{
			"filters":[{"field":"status","operator":"eq","value":"paid"}],
			"metrics":[
				{"op":"count","field":"*","alias":"order_count","label":"订单数"},
				{"op":"sum","field":"amount","alias":"total_amount","label":"总金额"},
				{"op":"avg","field":"amount","alias":"avg_amount","label":"平均金额"}
			]
		}`),
	})
	f.check(err)
	var metrics []map[string]any
	f.check(json.Unmarshal(metricRes.RowsJson, &metrics))
	if len(metrics) != 1 || metrics[0]["order_count"] != float64(2) ||
		metrics[0]["total_amount"] != "2000.75" || metrics[0]["avg_amount"] != "1000.375" {
		t.Fatalf("unexpected order metric reconciliation: %+v", metrics)
	}

	// 3. Reader permission check: allowed without phone, PermissionDenied with phone + audit logged.
	readerSession := f.routeQueryTurn(reader, "customers")
	readerQuery := f.delegate(reader, "query", "m33-reader-ok")
	okRes, err := f.queries.ExecuteReadQuery(readerQuery, &pb.ExecuteReadQueryRequest{
		Resource:         "customers",
		ExpectedRevision: 1,
		SessionId:        readerSession,
		ExpectedSeq:      2,
		PlanJson:         []byte(`{"select":["full_name","status"],"filters":[{"field":"company","operator":"is_null"}]}`),
	})
	f.check(err)
	if okRes.RowCount != 1 {
		t.Fatalf("expected 1 customer with null company, got %d", okRes.RowCount)
	}

	deniedCtx := f.delegate(reader, "query", "m33-reader-phone")
	_, err = f.queries.ExecuteReadQuery(deniedCtx, &pb.ExecuteReadQueryRequest{
		Resource:         "customers",
		ExpectedRevision: 1,
		SessionId:        readerSession,
		ExpectedSeq:      2,
		PlanJson:         []byte(`{"select":["full_name","phone"]}`),
	})
	f.expect(err, codes.PermissionDenied)

	var auditResult string
	f.check(f.admin.QueryRow(f.ctx, `SELECT metadata->>'result' FROM forma_sys.sys_audit_logs WHERE request_id='m33-reader-phone'`).Scan(&auditResult))
	if auditResult != "PermissionDenied" {
		t.Fatalf("expected PermissionDenied audit, got %q", auditResult)
	}

	// 4. Context mismatch & non-query scope checks.
	_, err = f.queries.ExecuteReadQuery(f.delegate(admin, "route", "m33-bad-scope"), &pb.ExecuteReadQueryRequest{
		Resource: "customers", ExpectedRevision: 1, SessionId: custSession, ExpectedSeq: 2,
		PlanJson: []byte(`{"select":["full_name"]}`),
	})
	f.expect(err, codes.PermissionDenied)

	_, err = f.queries.ExecuteReadQuery(adminQuery, &pb.ExecuteReadQueryRequest{
		Resource: "customers", ExpectedRevision: 1, SessionId: custSession, ExpectedSeq: 4,
		PlanJson: []byte(`{"select":["full_name"]}`),
	})
	f.expect(err, codes.Aborted)

	_, err = f.queries.ExecuteReadQuery(adminQuery, &pb.ExecuteReadQueryRequest{
		Resource: "customers", ExpectedRevision: 2, SessionId: custSession, ExpectedSeq: 2,
		PlanJson: []byte(`{"select":["full_name"]}`),
	})
	f.expect(err, codes.Aborted)

	// 5. 500-row hard cap and truncation flag.
	_, err = f.admin.Exec(f.ctx, `
		INSERT INTO app_data.orders (order_no, amount, status, order_date)
		SELECT 'BULK-' || g::text, 10.00, 'pending', DATE '2026-12-15'
		FROM generate_series(1, 505) AS g`)
	f.check(err)
	capRes, err := f.queries.ExecuteReadQuery(f.delegate(admin, "query", "m33-cap-500"), &pb.ExecuteReadQueryRequest{
		Resource:         "orders",
		ExpectedRevision: 1,
		SessionId:        ordSession,
		ExpectedSeq:      2,
		PlanJson:         []byte(`{"select":["order_no","amount"],"limit":500}`),
	})
	f.check(err)
	if capRes.RowCount != 500 || !capRes.Truncated {
		t.Fatalf("expected 500 truncated rows, got count=%d truncated=%v", capRes.RowCount, capRes.Truncated)
	}
	var capRows []map[string]any
	f.check(json.Unmarshal(capRes.RowsJson, &capRows))
	if len(capRows) != 500 {
		t.Fatalf("expected 500 JSON rows, got %d", len(capRows))
	}

	// 6. Query cancellation / timeout returns DeadlineExceeded.
	shortCtx, cancel := context.WithDeadline(f.delegate(admin, "query", "m33-timeout"), time.Now().Add(-time.Second))
	defer cancel()
	_, err = f.queries.ExecuteReadQuery(shortCtx, &pb.ExecuteReadQueryRequest{
		Resource: "orders", ExpectedRevision: 1, SessionId: ordSession, ExpectedSeq: 2,
		PlanJson: []byte(`{"select":["order_no"]}`),
	})
	f.expect(err, codes.DeadlineExceeded)
}
