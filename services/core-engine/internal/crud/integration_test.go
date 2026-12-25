package crud_test

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/crud"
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
	proposals pb.ProposalServiceClient
	catalog   pb.RegistryServiceClient
	pb.CrudServiceClient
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
	f := &fixture{t: t, admin: testdb.New(t)}
	f.check(migrations.Run(ctx, f.admin))
	pool := func(admin *pgx.Conn) *pgxpool.Pool {
		cfg, err := pgxpool.ParseConfig(admin.Config().ConnString())
		f.check(err)
		cfg.ConnConfig.Database = admin.Config().Database
		cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			_, err := c.Exec(ctx, "SET ROLE forma_core")
			return err
		}
		db, err := pgxpool.NewWithConfig(ctx, cfg)
		f.check(err)
		t.Cleanup(db.Close)
		return db
	}
	db, sandbox := pool(f.admin), pool(testdb.New(t))
	catalog, err := registry.New(db, nil)
	f.check(err)
	v := catalog.Validator()
	plans, err := proposal.New(db, sandbox, nil, v)
	f.check(err)
	const email, password = "crud@example.test", "customer crud test password"
	f.check(gateway.Bootstrap(ctx, db, email, []byte(password), "customers.phone"))
	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     strings.Repeat("02", 32),
		"CORE_AI_KEY":      strings.Repeat("03", 32),
	}
	cfg, err := gateway.LoadConfig(func(key string) string { return keys[key] })
	f.check(err)
	auth := gateway.New(db, cfg)
	listener := bufconn.Listen(1 << 20)
	server := grpc.NewServer(grpc.UnaryInterceptor(auth.Unary))
	pb.RegisterAuthServiceServer(server, auth)
	pb.RegisterRegistryServiceServer(server, catalog)
	pb.RegisterProposalServiceServer(server, plans)
	pb.RegisterCrudServiceServer(server, crud.New(db, v))
	go server.Serve(listener)
	t.Cleanup(server.Stop)
	conn, err := grpc.NewClient("passthrough:///crud", grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return listener.Dial() }))
	f.check(err)
	t.Cleanup(func() { conn.Close() })
	bff := metadata.AppendToOutgoingContext(ctx, "x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
	login, err := pb.NewAuthServiceClient(conn).Login(bff, &pb.LoginRequest{Email: email, Password: password})
	f.check(err)
	f.ctx = metadata.AppendToOutgoingContext(bff, "authorization", "Bearer "+login.AccessToken)
	f.proposals = pb.NewProposalServiceClient(conn)
	f.catalog = pb.NewRegistryServiceClient(conn)
	f.CrudServiceClient = pb.NewCrudServiceClient(conn)
	return f
}

func (f *fixture) publish(base int32, op map[string]any) {
	f.t.Helper()
	key := op["op"].(string)
	input, err := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "customers", "baseRevision": base,
		"summary": key, "operations": []any{op},
	})
	f.check(err)
	resp, err := f.proposals.CreateProposal(f.ctx, &pb.CreateProposalRequest{ProposalJson: input, IdempotencyKey: key})
	f.check(err)
	p := resp.Proposal
	_, err = f.proposals.ApproveAndApplyProposal(f.ctx, &pb.ApproveAndApplyProposalRequest{
		ProposalId: p.ProposalId, BaseRevision: p.BaseRevision, PlanHash: p.PlanHash,
	})
	f.check(err)
}

func (f *fixture) list(req *pb.ListRecordsRequest, total int64, count int) []map[string]any {
	f.t.Helper()
	out, err := f.ListRecords(f.ctx, req)
	f.check(err)
	var rows []map[string]any
	f.check(json.Unmarshal(out.ItemsJson, &rows))
	if out.Total != total || rows == nil || len(rows) != count {
		f.t.Fatalf("wanted %d of %d rows, got %d of %d", count, total, len(rows), out.Total)
	}
	return rows
}

func TestCrudIntegration(t *testing.T) {
	f := newFixture(t)
	raw, err := os.ReadFile("../../../../examples/schemas/customer/data.json")
	f.check(err)
	var data map[string]any
	f.check(json.Unmarshal(raw, &data))
	data["revision"] = 0
	f.publish(0, map[string]any{"op": "create_resource", "dataSchema": data})
	all := &pb.ListRecordsRequest{Resource: "customers", Page: 1, PageSize: 10}
	f.list(all, 0, 0)
	create := func(payload string) (*pb.CreateRecordResponse, error) {
		return f.CreateRecord(f.ctx, &pb.CreateRecordRequest{Resource: "customers", PayloadJson: []byte(payload)})
	}
	for _, bad := range []string{
		`{"full_name":"Li","phone":"13800000000","ph\u006fne":"13800000001"}`,
		`{"full_name":"Li","phone":"13800000000","id":"custom"}`,
		`{"full_name":"Li"}`,
		`{"full_name":"Li","phone":"123"}`,
		`{"full_name":"Li","phone":"13800000000","row_version":9}`,
		`{"full_name":"Li","phone":"13800000000","extra":"x"}`,
		`{"full_name":"Li","phone":"13800000000","status":"unknown"}`,
	} {
		_, err = create(bad)
		f.expect(err, codes.InvalidArgument)
	}
	const first = `{"full_name":"O'Brien %_","phone":"13800000000","company":"Original"}`
	a, err := create(first)
	f.check(err)
	var inserted map[string]any
	f.check(json.Unmarshal(a.RecordJson, &inserted))
	if a.RecordId == "" || inserted["id"] != a.RecordId || inserted["row_version"] != float64(1) ||
		inserted["status"] != "lead" || inserted["full_name"] != "O'Brien %_" || inserted["phone"] != "13800000000" {
		t.Fatalf("unexpected inserted record: %s", a.RecordJson)
	}
	_, err = create(first)
	f.expect(err, codes.AlreadyExists)
	b, err := create(`{"full_name":"O'Brien %_","phone":"13800000001"}`)
	f.check(err)
	_, err = create(`{"full_name":"Other","phone":"13800000002"}`)
	f.check(err)
	// A literal substring, two equal sort keys and an unrelated third record.
	page := &pb.ListRecordsRequest{Resource: "customers", Page: 1, PageSize: 1, SortField: "full_name", SortDir: "asc",
		FiltersJson: []byte(`[{"field":"full_name","operator":"ilike","value":"%_"}]`)}
	lo := f.list(page, 2, 1)[0]["id"]
	page.Page++
	hi := f.list(page, 2, 1)[0]["id"]
	if lo != min(a.RecordId, b.RecordId) || hi != max(a.RecordId, b.RecordId) {
		t.Fatal("pagination did not break ties by primary key")
	}
	page.Page++
	f.list(page, 2, 0)
	f.concurrentUpdates(a.RecordId)
	f.publish(1, map[string]any{"op": "deprecate_field", "fieldName": "company"})
	for _, row := range f.list(all, 3, 3) {
		if _, exists := row["company"]; exists {
			t.Fatal("deprecated field returned")
		}
	}
	_, err = create(`{"full_name":"New","phone":"13800000003","company":"hidden"}`)
	f.expect(err, codes.InvalidArgument)
	_, err = f.UpdateRecord(f.ctx, &pb.UpdateRecordRequest{Resource: "customers", RecordId: a.RecordId,
		ExpectedRowVersion: 2, PayloadJson: []byte(`{"company":"hidden"}`)})
	f.expect(err, codes.InvalidArgument)
	_, err = create(`{"full_name":"New","phone":"13800000003"}`)
	f.check(err)
	del := &pb.DeleteRecordRequest{Resource: "customers", RecordId: a.RecordId, ExpectedRowVersion: 1}
	_, err = f.DeleteRecord(f.ctx, del)
	f.expect(err, codes.Aborted)
	del.ExpectedRowVersion = 2
	deleted, err := f.DeleteRecord(f.ctx, del)
	f.check(err)
	if !deleted.Deleted {
		t.Fatal("soft deletion did not succeed")
	}
	var retained bool
	f.check(f.admin.QueryRow(f.ctx, "SELECT deleted_at IS NOT NULL AND company='Original' FROM app_data.customers WHERE id=$1", a.RecordId).Scan(&retained))
	if !retained {
		t.Fatal("soft deletion or deprecation discarded the physical value")
	}
	_, err = create(`{"full_name":"Retry","phone":"13800000000"}`)
	f.expect(err, codes.AlreadyExists)
	del.ExpectedRowVersion = 3
	_, err = f.DeleteRecord(f.ctx, del)
	f.expect(err, codes.NotFound)
	f.revokePhone(b.RecordId, all)
}

func TestRecordTypesAndAudit(t *testing.T) {
	f := newFixture(t)
	// Business columns may have the same names as internal SQL aliases.
	data := map[string]any{
		"schemaVersion": "1.0", "revision": 0, "resource": "customers", "displayName": "客户",
		"fields": []map[string]string{
			{"name": "page", "type": "json", "label": "扩展"},
			{"name": "changed", "type": "boolean", "label": "确认"},
			{"name": "amount", "type": "decimal", "label": "金额"},
			{"name": "due", "type": "date", "label": "到期"},
			{"name": "stamp", "type": "datetime", "label": "时间"},
		},
	}
	f.publish(0, map[string]any{"op": "create_resource", "dataSchema": data})
	create := func(payload string) (*pb.CreateRecordResponse, error) {
		return f.CreateRecord(f.ctx, &pb.CreateRecordRequest{Resource: "customers", PayloadJson: []byte(payload)})
	}
	_, err := create(`{"amount":"10.000000000000000001","due":"2026-12-21"}`)
	f.check(err)
	item, err := create(`{"amount":"2.300","page":{"label":"private-marker"},"changed":false,"due":"2026-12-20","stamp":"2026-12-20T11:30:00Z"}`)
	f.check(err)
	var obj map[string]any
	f.check(json.Unmarshal(item.RecordJson, &obj))
	if obj["changed"] != false || obj["page"].(map[string]any)["label"] != "private-marker" || obj["stamp"] != "2026-12-20T11:30:00.000000Z" {
		t.Fatalf("typed response: %s", item.RecordJson)
	}
	req := &pb.ListRecordsRequest{Resource: "customers", Page: 1, PageSize: 100, SortField: "amount"}
	rows := f.list(req, 2, 2)
	if rows[0]["amount"] != "2.300" || rows[1]["amount"] != "10.000000000000000001" {
		t.Fatalf("decimal sort or precision lost: %v", rows)
	}
	req.FiltersJson = []byte(`[{"field":"amount","operator":"gte_lte","value":[null,"10"]},{"field":"due","operator":"date_range","value":["2026-12-20","2026-12-21"]}]`)
	f.list(req, 1, 1)
	req.PageSize = 101
	_, err = f.ListRecords(f.ctx, req)
	f.expect(err, codes.InvalidArgument)
	var clean bool
	f.check(f.admin.QueryRow(f.ctx, `SELECT count(*) FILTER (WHERE target_id=$1 AND metadata->>'result'='OK')=1
		AND bool_and(metadata::text NOT LIKE '%private-marker%') FROM forma_sys.sys_audit_logs`, item.RecordId).Scan(&clean))
	if !clean {
		t.Fatal("expected one redacted audit for the created row")
	}
	_, err = f.admin.Exec(f.ctx, "REVOKE INSERT ON forma_sys.sys_audit_logs FROM forma_core")
	f.check(err)
	_, err = create(`{"amount":"99"}`)
	f.expect(err, codes.Unavailable)
	f.check(f.admin.QueryRow(f.ctx, "SELECT count(*)=2 FROM app_data.customers").Scan(&clean))
	if !clean {
		t.Fatal("record committed despite failed audit")
	}
}

func (f *fixture) concurrentUpdates(id string) {
	f.t.Helper()
	req := &pb.UpdateRecordRequest{Resource: "customers", RecordId: id, PayloadJson: []byte(`{"status":"active"}`)}
	_, err := f.UpdateRecord(f.ctx, req)
	f.expect(err, codes.InvalidArgument)
	req.ExpectedRowVersion = 1
	type outcome struct {
		response *pb.UpdateRecordResponse
		err      error
	}
	results := make(chan outcome, 2)
	for range 2 {
		go func() {
			r, err := f.UpdateRecord(f.ctx, req)
			results <- outcome{r, err}
		}()
	}
	one, two := <-results, <-results
	if one.err != nil {
		one, two = two, one
	}
	f.check(one.err)
	f.expect(two.err, codes.Aborted)
	var row map[string]any
	f.check(json.Unmarshal(one.response.RecordJson, &row))
	if row["id"] != id || row["row_version"] != float64(2) || row["status"] != "active" {
		f.t.Fatalf("unexpected updated record: %s", one.response.RecordJson)
	}
}

func (f *fixture) revokePhone(id string, all *pb.ListRecordsRequest) {
	f.t.Helper()
	// The same access token must reflect revoked grants on its next RPC.
	_, err := f.admin.Exec(f.ctx, `UPDATE forma_sys.sys_roles SET permissions =
		array_remove(array_remove(permissions,'field:customers.phone:read'),'field:customers.phone:write')
		WHERE code IN ('super_admin','admin')`)
	f.check(err)
	for _, row := range f.list(all, 3, 3) {
		if _, exists := row["phone"]; exists {
			f.t.Fatal("phone returned after grant revocation")
		}
	}
	_, err = f.ListRecords(f.ctx, &pb.ListRecordsRequest{Resource: "customers", Page: 1, PageSize: 10,
		FiltersJson: []byte(`[{"field":"phone","operator":"ilike","value":"138"}]`)})
	f.expect(err, codes.InvalidArgument)
	_, err = f.ListRecords(f.ctx, &pb.ListRecordsRequest{Resource: "customers", Page: 1, PageSize: 10,
		SortField: "phone"})
	f.expect(err, codes.InvalidArgument)
	_, err = f.UpdateRecord(f.ctx, &pb.UpdateRecordRequest{Resource: "customers", RecordId: id,
		ExpectedRowVersion: 1, PayloadJson: []byte(`{"phone":"13900000000"}`)})
	f.expect(err, codes.PermissionDenied)
	updated, err := f.UpdateRecord(f.ctx, &pb.UpdateRecordRequest{Resource: "customers", RecordId: id,
		ExpectedRowVersion: 1, PayloadJson: []byte(`{"status":"paused"}`)})
	f.check(err)
	var row map[string]any
	f.check(json.Unmarshal(updated.RecordJson, &row))
	if _, exists := row["phone"]; exists || row["status"] != "paused" {
		f.t.Fatal("authorized update leaked a hidden field or was not applied")
	}
	_, err = f.admin.Exec(f.ctx, `UPDATE forma_sys.sys_roles SET permissions=ARRAY['app:customers:update'] WHERE code IN ('super_admin','admin')`)
	f.check(err)
	_, err = f.ListRecords(f.ctx, all)
	f.expect(err, codes.PermissionDenied)
	writeOnly, err := f.UpdateRecord(f.ctx, &pb.UpdateRecordRequest{Resource: "customers", RecordId: id,
		ExpectedRowVersion: 2, PayloadJson: []byte(`{"status":"active"}`)})
	f.check(err)
	if writeOnly.RecordId != id || string(writeOnly.RecordJson) != "{}" {
		f.t.Fatal("write-only grant exposed record data")
	}
}
