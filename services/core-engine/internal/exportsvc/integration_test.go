package exportsvc_test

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
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/crud"
	"github.com/forma-ai/forma/services/core-engine/internal/exportsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/proposal"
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
	auth      pb.AuthServiceClient
	proposals pb.ProposalServiceClient
	crud      pb.CrudServiceClient
	exports   pb.ExportServiceClient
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
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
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
				stmt += "; SET default_transaction_read_only = on; SET statement_timeout = '15s'"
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

	catalog, err := registry.New(db, nil)
	f.check(err)
	v := catalog.Validator()
	plans, err := proposal.New(db, sandbox, nil, v)
	f.check(err)

	const email, password = "admin@example.test", "exportsvc integration password"
	f.check(gateway.Bootstrap(ctx, db, email, []byte(password), "customers.phone"))
	_, err = f.admin.Exec(ctx, `
		WITH u1 AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,'reader@example.test',password_hash,'Reader'
			FROM forma_sys.sys_users WHERE email='admin@example.test' RETURNING id
		), r1 AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','reader','Reader',ARRAY['app:customers:read']) RETURNING id
		), u2 AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,'nophone@example.test',password_hash,'NoPhone'
			FROM forma_sys.sys_users WHERE email='admin@example.test' RETURNING id
		), r2 AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','nophone','NoPhone',ARRAY['app:customers:read','app:customers:export']) RETURNING id
		)
		INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
		SELECT 'default',u1.id,r1.id FROM u1 CROSS JOIN r1
		UNION ALL
		SELECT 'default',u2.id,r2.id FROM u2 CROSS JOIN r2`)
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
	srv := grpc.NewServer(
		grpc.UnaryInterceptor(authServer.Unary),
		grpc.StreamInterceptor(authServer.Stream),
	)
	pb.RegisterAuthServiceServer(srv, authServer)
	pb.RegisterRegistryServiceServer(srv, catalog)
	pb.RegisterProposalServiceServer(srv, plans)
	pb.RegisterCrudServiceServer(srv, crud.New(db, v))
	pb.RegisterExportServiceServer(srv, exportsvc.New(db, ro, v))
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
	f.exports = pb.NewExportServiceClient(conn)
	return f
}

func (f *fixture) login(email string) context.Context {
	bff := metadata.NewOutgoingContext(f.ctx, metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", f.bffKey))
	res, err := f.auth.Login(bff, &pb.LoginRequest{Email: email, Password: "exportsvc integration password"})
	f.check(err)
	return metadata.NewOutgoingContext(f.ctx, metadata.Pairs(
		"x-forma-service", "bff",
		"x-forma-service-key", f.bffKey,
		"authorization", "Bearer "+res.AccessToken,
	))
}

func (f *fixture) issueExport(human context.Context, resource, actionID string, rev int32, sortField, sortDir string, filters []byte, reqID string) context.Context {
	res, err := f.auth.IssueDelegation(human, &pb.IssueDelegationRequest{
		Scope:            "export",
		Resource:         resource,
		ActionId:         actionID,
		ExpectedRevision: rev,
		FilterHash:       exportsvc.FilterHash(sortField, sortDir, filters),
	})
	f.check(err)
	return metadata.NewOutgoingContext(f.ctx, metadata.Pairs(
		"x-forma-service", "ai",
		"x-forma-service-key", f.aiKey,
		"authorization", "Bearer "+res.AccessToken,
		"x-request-id", reqID,
	))
}

func (f *fixture) publishAndMountExport(human context.Context, exampleDir, resource, actionID string, cols []string) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "examples", "schemas", exampleDir, "data.json"))
	f.check(err)
	var data map[string]any
	f.check(json.Unmarshal(raw, &data))
	data["revision"] = 0
	createInput, err := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      resource,
		"baseRevision":  0,
		"summary":       "create " + resource,
		"operations":    []any{map[string]any{"op": "create_resource", "dataSchema": data}},
	})
	f.check(err)
	prop, err := f.proposals.CreateProposal(human, &pb.CreateProposalRequest{
		ProposalJson: createInput, IdempotencyKey: "exp-create-" + resource,
	})
	f.check(err)
	base0 := int32(0)
	_, err = f.proposals.ApproveAndApplyProposal(human, &pb.ApproveAndApplyProposalRequest{
		ProposalId: prop.Proposal.ProposalId, BaseRevision: &base0, PlanHash: prop.Proposal.PlanHash,
	})
	f.check(err)

	patchInput, err := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      resource,
		"baseRevision":  1,
		"summary":       "mount export " + resource,
		"operations": []any{
			map[string]any{
				"op": "mount_action",
				"action": map[string]any{
					"id":         actionID,
					"label":      "导出 Excel",
					"scope":      "toolbar",
					"variant":    "outline",
					"icon":       "file-spreadsheet",
					"permission": "app:" + resource + ":export",
					"handler": map[string]any{
						"kind":               "builtin_export",
						"format":             "xlsx",
						"columns":            cols,
						"asyncThresholdRows": 5000,
					},
					"enabled": true,
				},
			},
		},
	})
	f.check(err)
	prop2, err := f.proposals.CreateProposal(human, &pb.CreateProposalRequest{
		ProposalJson: patchInput, IdempotencyKey: "exp-mount-" + resource,
	})
	f.check(err)
	base1 := int32(1)
	_, err = f.proposals.ApproveAndApplyProposal(human, &pb.ApproveAndApplyProposalRequest{
		ProposalId: prop2.Proposal.ProposalId, BaseRevision: &base1, PlanHash: prop2.Proposal.PlanHash,
	})
	f.check(err)
}

func collect(stream pb.ExportService_StreamExportClient) (*pb.ExportHeader, []map[string]any, error) {
	var header *pb.ExportHeader
	var rows []map[string]any
	for {
		chunk, err := stream.Recv()
		if err == io.EOF {
			return header, rows, nil
		}
		if err != nil {
			return header, rows, err
		}
		switch p := chunk.Payload.(type) {
		case *pb.StreamExportResponse_Header:
			header = p.Header
		case *pb.StreamExportResponse_RowsJson:
			var batch []map[string]any
			if err := json.Unmarshal(p.RowsJson, &batch); err != nil {
				return header, rows, err
			}
			rows = append(rows, batch...)
		}
	}
}

func TestStreamExportIntegration(t *testing.T) {
	f := newFixture(t)
	admin := f.login("admin@example.test")
	reader := f.login("reader@example.test")
	noPhone := f.login("nophone@example.test")

	f.publishAndMountExport(admin, "customer", "customers", "export_excel",
		[]string{"full_name", "phone", "company", "status", "created_at"})
	f.publishAndMountExport(admin, "order", "orders", "export_orders",
		[]string{"order_no", "amount", "status", "order_date"})

	createRow := func(resource string, payload map[string]any) string {
		b, err := json.Marshal(payload)
		f.check(err)
		res, err := f.crud.CreateRecord(admin, &pb.CreateRecordRequest{Resource: resource, PayloadJson: b})
		f.check(err)
		return res.RecordId
	}
	createRow("customers", map[string]any{"full_name": "=SUM(A1:A2)", "phone": "13900000001", "company": "星河科技", "status": "active"})
	delID := createRow("customers", map[string]any{"full_name": "乙", "phone": "13900000002", "company": "星河科技", "status": "active"})
	createRow("customers", map[string]any{"full_name": "丙", "phone": "13900000003", "status": "lead"})
	_, err := f.crud.DeleteRecord(admin, &pb.DeleteRecordRequest{Resource: "customers", RecordId: delID, ExpectedRowVersion: 1})
	f.check(err)

	// 1. Filtered export: active only -> 1 row (excludes soft-deleted 乙), exact column order & Chinese headers.
	activeFilter := []byte(`[{"field":"status","operator":"eq","value":"active"}]`)
	ctx1 := f.issueExport(admin, "customers", "export_excel", 2, "", "", activeFilter, "m34-active-ok")
	st1, err := f.exports.StreamExport(ctx1, &pb.StreamExportRequest{
		Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FiltersJson: activeFilter,
	})
	f.check(err)
	hdr1, rows1, err := collect(st1)
	f.check(err)
	var labels []string
	for _, c := range hdr1.Columns {
		labels = append(labels, c.Label)
	}
	if !slices.Equal(labels, []string{"客户姓名", "手机号", "所属公司", "客户状态", "创建时间"}) {
		t.Fatalf("unexpected header labels: %v", labels)
	}
	if hdr1.TotalRows != 1 || len(rows1) != 1 || rows1[0]["full_name"] != "=SUM(A1:A2)" || rows1[0]["phone"] != "13900000001" {
		t.Fatalf("unexpected exported active rows: %+v", rows1)
	}

	// 2. Empty set (0 rows) -> valid header with TotalRows == 0 and no row chunks.
	emptyFilter := []byte(`[{"field":"status","operator":"eq","value":"churned"}]`)
	ctxEmpty := f.issueExport(admin, "customers", "export_excel", 2, "", "", emptyFilter, "m34-empty-ok")
	stEmpty, err := f.exports.StreamExport(ctxEmpty, &pb.StreamExportRequest{
		Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FiltersJson: emptyFilter,
	})
	f.check(err)
	hdrEmpty, rowsEmpty, err := collect(stEmpty)
	f.check(err)
	if hdrEmpty == nil || hdrEmpty.TotalRows != 0 || len(rowsEmpty) != 0 || len(hdrEmpty.Columns) != 5 {
		t.Fatalf("unexpected empty export: hdr=%+v rows=%d", hdrEmpty, len(rowsEmpty))
	}

	// 3. Filter tamper against bound export delegation -> PermissionDenied.
	stTamper, err := f.exports.StreamExport(ctx1, &pb.StreamExportRequest{
		Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FiltersJson: []byte(`[]`),
	})
	f.check(err)
	_, _, err = collect(stTamper)
	f.expect(err, codes.PermissionDenied)

	// 4. Reader without export grant cannot even obtain delegation; user without phone field grant is denied at StreamExport.
	_, err = f.auth.IssueDelegation(reader, &pb.IssueDelegationRequest{
		Scope: "export", Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2,
		FilterHash: exportsvc.FilterHash("", "", []byte(`[]`)),
	})
	f.expect(err, codes.PermissionDenied)

	noPhoneCtx := f.issueExport(noPhone, "customers", "export_excel", 2, "", "", []byte(`[]`), "m34-nophone-deny")
	stNoPhone, err := f.exports.StreamExport(noPhoneCtx, &pb.StreamExportRequest{
		Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FiltersJson: []byte(`[]`),
	})
	f.check(err)
	_, _, err = collect(stNoPhone)
	f.expect(err, codes.PermissionDenied)

	var auditResult string
	f.check(f.admin.QueryRow(f.ctx, `SELECT metadata->>'result' FROM forma_sys.sys_audit_logs
		WHERE request_id='m34-nophone-deny' AND action='/forma.v1.ExportService/StreamExport'`).Scan(&auditResult))
	if auditResult != "PermissionDenied" {
		t.Fatalf("expected PermissionDenied audit for nophone, got %q", auditResult)
	}

	// 5. Boundary: 5000 rows succeeds completely; 5001 rows fails with FailedPrecondition and streams 0 chunks.
	_, err = f.admin.Exec(f.ctx, `
		INSERT INTO app_data.orders (order_no, amount, status, order_date)
		SELECT 'ORD-' || lpad(g::text, 5, '0'), 10.50, 'paid', DATE '2026-12-20'
		FROM generate_series(1, 5000) AS g`)
	f.check(err)

	ctx5000 := f.issueExport(admin, "orders", "export_orders", 2, "", "", []byte(`[]`), "m34-5000-ok")
	st5000, err := f.exports.StreamExport(ctx5000, &pb.StreamExportRequest{
		Resource: "orders", ActionId: "export_orders", ExpectedRevision: 2, FiltersJson: []byte(`[]`),
	})
	f.check(err)
	hdr5000, rows5000, err := collect(st5000)
	f.check(err)
	if hdr5000.TotalRows != 5000 || len(rows5000) != 5000 {
		t.Fatalf("expected 5000 exported rows, got hdr=%d rows=%d", hdr5000.TotalRows, len(rows5000))
	}

	// Cancel mid-stream on 5000 rows.
	cancelCtx, cancel := context.WithCancel(f.issueExport(admin, "orders", "export_orders", 2, "", "", []byte(`[]`), "m34-cancel"))
	stCancel, err := f.exports.StreamExport(cancelCtx, &pb.StreamExportRequest{
		Resource: "orders", ActionId: "export_orders", ExpectedRevision: 2, FiltersJson: []byte(`[]`),
	})
	f.check(err)
	_, err = stCancel.Recv() // header
	f.check(err)
	cancel()
	for {
		_, err = stCancel.Recv()
		if err != nil {
			f.expect(err, codes.Canceled)
			break
		}
	}

	// Row 5001 -> FailedPrecondition with zero header/row chunks (no silent truncation).
	_, err = f.admin.Exec(f.ctx, `
		INSERT INTO app_data.orders (order_no, amount, status, order_date)
		VALUES ('ORD-05001', 10.50, 'paid', DATE '2026-12-20')`)
	f.check(err)
	ctx5001 := f.issueExport(admin, "orders", "export_orders", 2, "", "", []byte(`[]`), "m34-5001-limit")
	st5001, err := f.exports.StreamExport(ctx5001, &pb.StreamExportRequest{
		Resource: "orders", ActionId: "export_orders", ExpectedRevision: 2, FiltersJson: []byte(`[]`),
	})
	f.check(err)
	hdr5001, rows5001, err := collect(st5001)
	f.expect(err, codes.FailedPrecondition)
	if hdr5001 != nil || len(rows5001) != 0 {
		t.Fatalf("5001-row export must not stream partial data: hdr=%v rows=%d", hdr5001, len(rows5001))
	}
}
