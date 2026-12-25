package proposal

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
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

type proposalTest struct {
	t         *testing.T
	ctx       context.Context
	admin     *pgx.Conn
	client    pb.ProposalServiceClient
	generator func() context.Context
}

func (s *proposalTest) check(err error) {
	s.t.Helper()
	if err != nil {
		s.t.Fatal(err)
	}
}

func (s *proposalTest) expect(err error, code codes.Code) {
	s.t.Helper()
	if status.Code(err) != code {
		s.t.Fatalf("wanted %v, got %v", code, err)
	}
}

func (s *proposalTest) exec(sql string, args ...any) {
	s.t.Helper()
	_, err := s.admin.Exec(s.ctx, sql, args...)
	s.check(err)
}

func (s *proposalTest) assertSQL(sql string, args ...any) {
	s.t.Helper()
	var ok bool
	s.check(s.admin.QueryRow(s.ctx, sql, args...).Scan(&ok))
	if !ok {
		s.t.Fatalf("database assertion failed: %s", sql)
	}
}

func newProposalTest(t *testing.T) *proposalTest {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	t.Cleanup(cancel)
	s := &proposalTest{t: t, ctx: ctx, admin: testdb.New(t)}
	s.check(migrations.Run(ctx, s.admin))
	pool := func(admin *pgx.Conn) *pgxpool.Pool {
		cfg, err := pgxpool.ParseConfig(admin.Config().ConnString())
		s.check(err)
		cfg.ConnConfig.Database = admin.Config().Database
		cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			_, err := c.Exec(ctx, "SET ROLE forma_core")
			return err
		}
		db, err := pgxpool.NewWithConfig(ctx, cfg)
		s.check(err)
		t.Cleanup(db.Close)
		return db
	}
	db, sandbox := pool(s.admin), pool(testdb.New(t))
	v, err := registry.NewValidator()
	s.check(err)
	if _, err = New(db, db, nil, v); err == nil {
		t.Fatal("accepted the application database as a preview sandbox")
	}
	handler, err := New(db, sandbox, nil, v)
	s.check(err)
	const email, password = "proposal@example.test", "proposal test password"
	s.check(gateway.Bootstrap(ctx, db, email, []byte(password), "customers.phone"))
	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     strings.Repeat("02", 32),
		"CORE_AI_KEY":      strings.Repeat("03", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	s.check(err)
	auth := gateway.New(db, cfg)
	listener := bufconn.Listen(1 << 20)
	srv := grpc.NewServer(grpc.UnaryInterceptor(auth.Unary))
	pb.RegisterAuthServiceServer(srv, auth)
	pb.RegisterProposalServiceServer(srv, handler)
	go srv.Serve(listener)
	t.Cleanup(srv.Stop)
	conn, err := grpc.NewClient("passthrough:///proposals", grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return listener.DialContext(ctx) }))
	s.check(err)
	t.Cleanup(func() { conn.Close() })
	bff := metadata.AppendToOutgoingContext(ctx, "x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
	login, err := pb.NewAuthServiceClient(conn).Login(bff, &pb.LoginRequest{Email: email, Password: password})
	s.check(err)
	s.ctx = metadata.AppendToOutgoingContext(bff, "authorization", "Bearer "+login.AccessToken)
	s.client = pb.NewProposalServiceClient(conn)
	s.generator = func() context.Context {
		token, err := pb.NewAuthServiceClient(conn).IssueDelegation(s.ctx, &pb.IssueDelegationRequest{Scope: "generate"})
		s.check(err)
		return metadata.AppendToOutgoingContext(ctx, "x-forma-service", "ai", "x-forma-service-key", keys["CORE_AI_KEY"],
			"authorization", "Bearer "+token.AccessToken)
	}
	return s
}

func (s *proposalTest) request(key string, base int32, ops ...map[string]any) *pb.CreateProposalRequest {
	s.t.Helper()
	body, err := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "customers", "baseRevision": base, "summary": key,
		"operations": ops,
	})
	s.check(err)
	return &pb.CreateProposalRequest{ProposalJson: body, IdempotencyKey: "integration-test-" + key}
}

func (s *proposalTest) submit(req *pb.CreateProposalRequest) *pb.ProposalSummary {
	s.t.Helper()
	resp, err := s.client.CreateProposal(s.ctx, req)
	s.check(err)
	p := resp.GetProposal()
	if p.GetStatus() != "pending" || p.BaseRevision == nil || len(p.PlanHash) != 64 ||
		p.Impact == "" || p.RiskLevel == "" || p.Resource != "customers" || !json.Valid(p.ProposalJson) {
		s.t.Fatalf("invalid pending proposal: %v", p)
	}
	if _, err := time.Parse(time.RFC3339, p.ExpiresAt); err != nil {
		s.t.Fatal(err)
	}
	var changes map[string][]json.RawMessage
	s.check(json.Unmarshal(p.DiffJson, &changes))
	for _, layer := range []string{"data", "view", "action"} {
		if changes[layer] == nil {
			s.t.Fatalf("missing %s diff: %s", layer, p.DiffJson)
		}
	}
	return p
}

func confirmation(p *pb.ProposalSummary) *pb.ApproveAndApplyProposalRequest {
	return &pb.ApproveAndApplyProposalRequest{
		ProposalId: p.ProposalId, BaseRevision: p.BaseRevision, PlanHash: p.PlanHash,
	}
}

func (s *proposalTest) apply(p *pb.ProposalSummary, want int32) {
	s.t.Helper()
	resp, err := s.client.ApproveAndApplyProposal(s.ctx, confirmation(p))
	s.check(err)
	if resp.GetResult().GetNewRevision() != want || resp.Result.Resource != "customers" || resp.Result.Status != "applied" {
		s.t.Fatalf("unexpected result: %v", resp)
	}
	read, err := s.client.GetProposal(s.ctx, &pb.GetProposalRequest{ProposalId: p.ProposalId})
	s.check(err)
	if read.GetProposal().GetResultRevision() != want || read.Proposal.Status != "applied" || read.Proposal.PlanHash != p.PlanHash {
		s.t.Fatalf("inconsistent proposal details: %v", read)
	}
}

func TestProposalIntegration(t *testing.T) {
	s := newProposalTest(t)
	raw, err := os.ReadFile("../../../../examples/schemas/customer/data.json")
	s.check(err)
	var data map[string]any
	s.check(json.Unmarshal(raw, &data))
	data["revision"] = 0
	// Structurally valid but no integer can satisfy this range. The synthetic
	// insert fails in the sandbox, before storing a pending proposal.
	impossible := map[string]any{"op": "create_resource", "dataSchema": map[string]any{
		"resource": "customers", "schemaVersion": "1.0", "revision": 0, "displayName": "Impossible",
		"fields": []any{map[string]any{"name": "amount", "label": "Amount", "type": "integer",
			"validation": map[string]any{"required": true, "min": 1.1, "max": 1.2}}},
	}}
	_, err = s.client.CreateProposal(s.ctx, s.request("invalid-preview", 0, impossible))
	s.expect(err, codes.FailedPrecondition)
	s.assertSQL("SELECT to_regclass('app_data.customers') IS NULL AND NOT EXISTS (SELECT FROM forma_sys.sys_change_proposals)")
	req := s.request("create", 0, map[string]any{"op": "create_resource", "dataSchema": data})
	p := s.submit(req)
	if len(p.DryRunSql) == 0 || *p.BaseRevision != 0 {
		t.Fatal("creation preview missing SQL or explicit zero baseline")
	}
	if replay := s.submit(req); replay.ProposalId != p.ProposalId || replay.PlanHash != p.PlanHash {
		t.Fatal("request replay created a new plan")
	}
	data["displayName"] = "Different customers"
	_, err = s.client.CreateProposal(s.ctx, s.request("create", 0, map[string]any{"op": "create_resource", "dataSchema": data}))
	s.expect(err, codes.AlreadyExists)
	missing := confirmation(p)
	missing.BaseRevision = nil
	_, err = s.client.ApproveAndApplyProposal(s.ctx, missing)
	s.expect(err, codes.InvalidArgument)
	tampered := confirmation(p)
	tampered.PlanHash = strings.Repeat("0", 64)
	_, err = s.client.ApproveAndApplyProposal(s.ctx, tampered)
	s.expect(err, codes.FailedPrecondition)
	const untouched = `SELECT to_regclass('app_data.customers') IS NULL
		AND NOT EXISTS (SELECT FROM forma_sys.sys_schemas)
		AND NOT EXISTS (SELECT FROM forma_sys.sys_schema_revisions)
		AND (SELECT status='pending' FROM forma_sys.sys_change_proposals WHERE id=$1)`
	s.assertSQL(untouched, p.ProposalId)

	// Force publication to fail after the CREATE TABLE step.
	s.exec("ALTER TABLE forma_sys.sys_schema_revisions ADD CONSTRAINT fail_publication CHECK (resource <> 'customers')")
	failed := metadata.AppendToOutgoingContext(s.ctx, "x-request-id", "test-failed-publish")
	_, err = s.client.ApproveAndApplyProposal(failed, confirmation(p))
	s.expect(err, codes.FailedPrecondition)
	s.assertSQL(untouched, p.ProposalId)
	s.assertSQL(`SELECT count(*)=1 AND bool_and(metadata->>'result'='FailedPrecondition')
		FROM forma_sys.sys_audit_logs WHERE request_id='test-failed-publish'`)
	s.exec("ALTER TABLE forma_sys.sys_schema_revisions DROP CONSTRAINT fail_publication")

	if !testing.Short() {
		// Stall the revision write after DDL. The database statement timeout
		// must abort publication before either the sleep or the RPC expires.
		s.exec(`CREATE FUNCTION forma_sys.slow_revision() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN PERFORM pg_sleep(20); RETURN NEW; END $$;
			CREATE TRIGGER slow_revision BEFORE INSERT ON forma_sys.sys_schema_revisions
			FOR EACH ROW EXECUTE FUNCTION forma_sys.slow_revision()`)
		slow := metadata.AppendToOutgoingContext(s.ctx, "x-request-id", "test-statement-timeout")
		_, err = s.client.ApproveAndApplyProposal(slow, confirmation(p))
		s.expect(err, codes.DeadlineExceeded)
		s.assertSQL(untouched, p.ProposalId)
		s.assertSQL(`SELECT count(*)=1 AND bool_and(metadata->>'result'='DeadlineExceeded')
			FROM forma_sys.sys_audit_logs WHERE request_id='test-statement-timeout'`)
		s.exec("DROP FUNCTION forma_sys.slow_revision() CASCADE")
	}

	// Success audit is part of the publishing transaction.
	s.exec("REVOKE INSERT ON forma_sys.sys_audit_logs FROM forma_core")
	_, err = s.client.ApproveAndApplyProposal(s.ctx, confirmation(p))
	s.expect(err, codes.Unavailable)
	s.assertSQL(untouched, p.ProposalId)
	s.exec("GRANT INSERT ON forma_sys.sys_audit_logs TO forma_core")

	// Hold a row lock through the RPC. The service timeout must fire before
	// the request deadline, and it must not retry or change the pending plan.
	lock, err := s.admin.Begin(s.ctx)
	s.check(err)
	_, err = lock.Exec(s.ctx, "SELECT id FROM forma_sys.sys_change_proposals WHERE id=$1 FOR UPDATE", p.ProposalId)
	s.check(err)
	ctx, cancel := context.WithTimeout(s.ctx, 8*time.Second)
	_, err = s.client.ApproveAndApplyProposal(ctx, confirmation(p))
	cancel()
	s.check(lock.Rollback(s.ctx))
	s.expect(err, codes.Aborted)
	s.assertSQL(untouched, p.ProposalId)
	s.testRevokedWhileWaiting(p)
	s.assertSQL(untouched, p.ProposalId)

	type outcome struct {
		response *pb.ApproveAndApplyProposalResponse
		err      error
	}
	done := make(chan outcome, 2)
	for range 2 {
		go func() {
			res, err := s.client.ApproveAndApplyProposal(s.ctx, confirmation(p))
			done <- outcome{res, err}
		}()
	}
	for range 2 {
		r := <-done
		s.check(r.err)
		if r.response.GetResult().GetNewRevision() != 1 {
			t.Fatal("concurrent confirmation did not return revision 1")
		}
	}
	s.apply(p, 1)
	s.assertSQL(`SELECT count(*)=1 AND bool_and(revision=1 AND proposal_id=$1)
		FROM forma_sys.sys_schema_revisions`, p.ProposalId)
	s.assertSQL(`SELECT count(*)=1 FROM forma_sys.sys_audit_logs
		WHERE target_id=$1 AND metadata->>'planHash'=$2 AND metadata->>'revision'='1'
		AND metadata->>'result'='OK'`, p.ProposalId, p.PlanHash)
	s.exec("INSERT INTO app_data.customers (full_name,phone) VALUES ('Integration','13800000000')")
	s.assertSQL("SELECT status='lead' FROM app_data.customers")
	replay, err := s.client.CreateProposal(s.ctx, req)
	s.check(err)
	if replay.GetProposal().GetProposalId() != p.ProposalId || replay.GetProposal().GetResultRevision() != 1 {
		t.Fatal("applied request replay did not return its original result")
	}
	s.testDecisions()
	s.testRollback()
	s.testDecisionRace()
}

func (s *proposalTest) testRevokedWhileWaiting(p *pb.ProposalSummary) {
	s.t.Helper()
	// Wait for the authenticated RPC to block on the proposal row before
	// revoking its grant. The transaction must check the grant again.
	tx, err := s.admin.Begin(s.ctx)
	s.check(err)
	defer tx.Rollback(context.Background())
	_, err = tx.Exec(s.ctx, "SELECT id FROM forma_sys.sys_change_proposals WHERE id=$1 FOR UPDATE", p.ProposalId)
	s.check(err)
	done := make(chan error, 1)
	go func() {
		_, err := s.client.ApproveAndApplyProposal(s.ctx, confirmation(p))
		done <- err
	}()
	ctx, cancel := context.WithTimeout(s.ctx, 2*time.Second)
	defer cancel()
	for {
		var blocked bool
		s.check(tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_locks
			WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))`).Scan(&blocked))
		if blocked {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	_, err = tx.Exec(s.ctx, `UPDATE forma_sys.sys_roles
		SET permissions=array_remove(permissions,'sys:schema:approve') WHERE code IN ('super_admin','admin')`)
	s.check(err)
	s.check(tx.Commit(s.ctx))
	s.expect(<-done, codes.PermissionDenied)
	s.exec(`UPDATE forma_sys.sys_roles SET permissions=array_append(permissions,'sys:schema:approve') WHERE code IN ('super_admin','admin')`)
}

func (s *proposalTest) testDecisionRace() {
	s.t.Helper()
	p := s.submit(s.request("race", 5, map[string]any{"op": "toggle_action", "actionId": "edit", "enabled": false}))
	if len(p.DryRunSql) > 0 {
		s.t.Fatal("action toggle must not emit SQL")
	}
	done := make(chan error, 2)
	go func() {
		_, err := s.client.ApproveAndApplyProposal(s.ctx, confirmation(p))
		done <- err
	}()
	go func() {
		_, err := s.client.RejectProposal(s.ctx, &pb.RejectProposalRequest{
			ProposalId: p.ProposalId, BaseRevision: p.BaseRevision, PlanHash: p.PlanHash, Reason: "cancel",
		})
		done <- err
	}()
	first, second := <-done, <-done
	if first != nil {
		first, second = second, first
	}
	s.check(first)
	s.expect(second, codes.FailedPrecondition)
	s.assertSQL(`SELECT (p.status='applied' AND s.current_revision=6 AND
		s.action_schema->'actions' @> '[{"id":"edit","enabled":false}]'::jsonb)
		OR (p.status='rejected' AND s.current_revision=5)
		FROM forma_sys.sys_change_proposals p JOIN forma_sys.sys_schemas s USING(workspace_id,resource)
		WHERE p.id=$1`, p.ProposalId)
}

func (s *proposalTest) testDecisions() {
	s.t.Helper()
	op := map[string]any{"op": "upsert_view_column", "column": map[string]any{"field": "full_name", "label": "New label"}}
	drift := s.submit(s.request("drift", 1, op))
	s.exec("ALTER TABLE app_data.customers ALTER COLUMN status SET DEFAULT 'wrong'")
	_, err := s.client.ApproveAndApplyProposal(s.ctx, confirmation(drift))
	s.expect(err, codes.FailedPrecondition)
	s.exec("ALTER TABLE app_data.customers ALTER COLUMN status SET DEFAULT 'lead'")
	s.exec("UPDATE forma_sys.sys_change_proposals SET proposal_payload=jsonb_set(proposal_payload,'{Changes,Impact}','\"tampered\"') WHERE id=$1", drift.ProposalId)
	_, err = s.client.ApproveAndApplyProposal(s.ctx, confirmation(drift))
	s.expect(err, codes.FailedPrecondition)
	reject := s.submit(s.request("reject", 1, op))
	rejected, err := s.client.RejectProposal(s.ctx, &pb.RejectProposalRequest{
		ProposalId: reject.ProposalId, BaseRevision: reject.BaseRevision, PlanHash: reject.PlanHash, Reason: "Not approved",
	})
	s.check(err)
	if rejected.GetProposal().GetStatus() != "rejected" {
		s.t.Fatal("rejection was not persisted")
	}
	_, err = s.client.ApproveAndApplyProposal(s.ctx, confirmation(reject))
	s.expect(err, codes.FailedPrecondition)

	expired := s.submit(s.request("expire", 1, op))
	s.exec("UPDATE forma_sys.sys_change_proposals SET expires_at=now()-interval '1 minute' WHERE id=$1", expired.ProposalId)
	_, err = s.client.ApproveAndApplyProposal(s.ctx, confirmation(expired))
	s.expect(err, codes.FailedPrecondition)

	stale := s.submit(s.request("stale", 1, op))
	add := s.submit(s.request("add", 1, map[string]any{
		"op": "add_field", "field": map[string]any{"name": "remarks", "type": "text", "label": "Remarks"},
	}))
	s.apply(add, 2)
	_, err = s.client.ApproveAndApplyProposal(s.ctx, confirmation(stale))
	s.expect(err, codes.Aborted)
	s.assertSQL("SELECT current_revision=2 FROM forma_sys.sys_schemas WHERE resource='customers'")
	s.assertSQL("SELECT status='pending' FROM forma_sys.sys_change_proposals WHERE id=$1", stale.ProposalId)
	s.exec("UPDATE app_data.customers SET remarks='retained'")
	view := s.submit(s.request("view", 2, op))
	if len(view.DryRunSql) != 0 {
		s.t.Fatal("view patch generated DDL")
	}
	s.apply(view, 3)
	s.assertSQL(`SELECT view_schema->'columns' @> '[{"field":"full_name","label":"New label"}]'::jsonb
		FROM forma_sys.sys_schemas WHERE resource='customers'`)
}

func (s *proposalTest) testRollback() {
	s.t.Helper()
	deprecate := s.submit(s.request("deprecate", 3,
		map[string]any{"op": "deprecate_field", "fieldName": "remarks"},
		map[string]any{"op": "toggle_action", "actionId": "edit", "enabled": false}))
	s.apply(deprecate, 4)
	s.assertSQL(`SELECT action_schema->'actions' @> '[{"id":"edit","enabled":false}]'::jsonb FROM forma_sys.sys_schemas`)
	s.assertSQL(`SELECT EXISTS(SELECT FROM forma_sys.sys_schemas, jsonb_array_elements(data_schema->'fields') f
		WHERE f->>'name'='remarks' AND f->>'deprecatedAt' IS NOT NULL)`)
	s.exec("INSERT INTO app_data.customers (full_name,phone) VALUES ('Later','13800000001')")
	base, target := int32(4), int32(3)
	req := &pb.CreateRollbackProposalRequest{Resource: "customers", BaseRevision: &base, TargetRevision: &target,
		IdempotencyKey: "integration-test-rollback"}
	rollback, err := s.client.CreateRollbackProposal(s.ctx, req)
	s.check(err)
	p := rollback.GetProposal()
	if p.GetStatus() != "pending" || p.GetBaseRevision() != 4 || len(p.DryRunSql) != 0 {
		s.t.Fatalf("unexpected rollback preview: %v", p)
	}
	s.assertSQL("SELECT current_revision=4 FROM forma_sys.sys_schemas WHERE resource='customers'")
	s.apply(p, 5)
	s.apply(p, 5)
	s.assertSQL(`SELECT count(*)=5 AND count(*) FILTER (WHERE revision=5 AND restored_from_revision=3)=1
		FROM forma_sys.sys_schema_revisions WHERE resource='customers'`)
	s.assertSQL(`SELECT s.current_revision=5 AND (s.data_schema-'revision')=(h.data_schema-'revision')
		AND (s.view_schema-'revision')=(h.view_schema-'revision')
		AND (s.action_schema-'revision')=(h.action_schema-'revision')
		FROM forma_sys.sys_schemas s JOIN forma_sys.sys_schema_revisions h USING(workspace_id,resource)
		WHERE h.revision=3`)
	s.assertSQL("SELECT count(*)=2 AND count(*) FILTER (WHERE remarks='retained')=1 FROM app_data.customers")
}
