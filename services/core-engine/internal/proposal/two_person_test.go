package proposal

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"strings"
	"testing"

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
)

func TestTwoPersonApprovalAndRoleRevocation(t *testing.T) {
	if os.Getenv("FORMA_TEST_ADMIN_URL") == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL to run integration tests")
	}
	ctx := t.Context()
	admin := testdb.New(t)
	if err := migrations.Run(ctx, admin); err != nil {
		t.Fatal(err)
	}
	previewAdmin := testdb.New(t)
	openPool := func(conn *pgx.Conn) *pgxpool.Pool {
		pcfg, err := pgxpool.ParseConfig(conn.Config().ConnString())
		if err != nil {
			t.Fatal(err)
		}
		pcfg.ConnConfig.Database = conn.Config().Database
		pcfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			_, err := c.Exec(ctx, "SET ROLE forma_core")
			return err
		}
		pool, err := pgxpool.NewWithConfig(ctx, pcfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(pool.Close)
		return pool
	}
	db := openPool(admin)
	preview := openPool(previewAdmin)

	aliceEmail := "alice@example.test"
	bobEmail := "bob@example.test"
	pass := "correct-horse-battery-staple"
	if err := gateway.Bootstrap(ctx, db, aliceEmail, []byte(pass)); err != nil {
		t.Fatal(err)
	}
	// Create bob with the same admin role so both alice and bob can propose & approve.
	var bobID string
	if err := admin.QueryRow(ctx, `
		WITH bob AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,$1,password_hash,'Bob'
			FROM forma_sys.sys_users WHERE email=$2 RETURNING id
		)
		INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
		SELECT 'default',bob.id,r.id FROM bob
		JOIN forma_sys.sys_roles r ON r.workspace_id='default' AND r.code IN ('super_admin','admin')
		RETURNING user_id::text`, bobEmail, aliceEmail).Scan(&bobID); err != nil {
		t.Fatal(err)
	}
	// Create or update a non-approver role for later role-change invalidation check.
	if _, err := admin.Exec(ctx, `INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
		VALUES ('default','viewer','Viewer',ARRAY['app:customers:read'])
		ON CONFLICT (workspace_id, code) DO UPDATE SET permissions = EXCLUDED.permissions`); err != nil {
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
	propSvc, err := New(db, preview, nil, catalog.Validator())
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer(grpc.UnaryInterceptor(auth.Unary))
	pb.RegisterAuthServiceServer(srv, auth)
	pb.RegisterProposalServiceServer(srv, propSvc)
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
	propClient := pb.NewProposalServiceClient(conn)

	bffCtx := func(token, reqID string) context.Context {
		md := metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
		if token != "" {
			md.Set("authorization", "Bearer "+token)
		}
		if reqID != "" {
			md.Set("x-request-id", reqID)
		}
		return metadata.NewOutgoingContext(ctx, md)
	}

	aliceLogin, err := authClient.Login(bffCtx("", ""), &pb.LoginRequest{Email: aliceEmail, Password: pass})
	if err != nil {
		t.Fatal(err)
	}
	bobLogin, err := authClient.Login(bffCtx("", ""), &pb.LoginRequest{Email: bobEmail, Password: pass})
	if err != nil {
		t.Fatal(err)
	}

	// Enable two-person approval for the workspace.
	if err := gateway.SetTwoPersonApproval(ctx, db, "default", true); err != nil {
		t.Fatal(err)
	}

	data := map[string]any{
		"schemaVersion": "1.0",
		"resource":      "customers",
		"displayName":   "客户管理",
		"revision":      0,
		"fields": []any{
			map[string]any{"name": "full_name", "label": "姓名", "type": "text", "validation": map[string]any{"required": true}},
		},
	}
	rawCreate, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      "customers",
		"baseRevision":  0,
		"summary":       "Create customers under two-person approval",
		"operations":    []any{map[string]any{"op": "create_resource", "dataSchema": data}},
	})
	created, err := propClient.CreateProposal(bffCtx(aliceLogin.AccessToken, "m42-prop-1"), &pb.CreateProposalRequest{
		IdempotencyKey: "m42-two-person-1", ProposalJson: rawCreate,
	})
	if err != nil {
		t.Fatal(err)
	}
	base0 := int32(0)

	// Alice (the proposer) MUST be rejected when trying to self-approve.
	_, err = propClient.ApproveAndApplyProposal(bffCtx(aliceLogin.AccessToken, "m42-self-approve"), &pb.ApproveAndApplyProposalRequest{
		ProposalId: created.Proposal.ProposalId, BaseRevision: &base0, PlanHash: created.Proposal.PlanHash,
	})
	if status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied for self-approval, got %v", err)
	}
	var tableMissing bool
	if err := admin.QueryRow(ctx, "SELECT to_regclass('app_data.customers') IS NULL").Scan(&tableMissing); err != nil || !tableMissing {
		t.Fatalf("self-approval must not create table: missing=%v err=%v", tableMissing, err)
	}
	var audited bool
	if err := admin.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM forma_sys.sys_audit_logs
		WHERE workspace_id='default' AND request_id='m42-self-approve' AND metadata->>'result'='PermissionDenied'
	)`).Scan(&audited); err != nil || !audited {
		t.Fatalf("expected denied self-approval audit entry: audited=%v err=%v", audited, err)
	}

	// Bob (a second approver) CAN approve and apply v1.
	applied, err := propClient.ApproveAndApplyProposal(bffCtx(bobLogin.AccessToken, "m42-bob-approve"), &pb.ApproveAndApplyProposalRequest{
		ProposalId: created.Proposal.ProposalId, BaseRevision: &base0, PlanHash: created.Proposal.PlanHash,
	})
	if err != nil {
		t.Fatalf("expected second approver to succeed, got %v", err)
	}
	if applied.Result.NewRevision != 1 || applied.Result.Status != "applied" {
		t.Fatalf("unexpected apply result: %+v", applied)
	}

	// Alice proposes v2, then Bob's role changes to viewer -> Bob's old token must be invalidated!
	rawPatch, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0",
		"resource":      "customers",
		"baseRevision":  1,
		"summary":       "Add notes field",
		"operations":    []any{map[string]any{"op": "add_field", "field": map[string]any{"name": "notes", "label": "备注", "type": "text"}}},
	})
	p2, err := propClient.CreateProposal(bffCtx(aliceLogin.AccessToken, "m42-prop-2"), &pb.CreateProposalRequest{
		IdempotencyKey: "m42-two-person-2", ProposalJson: rawPatch,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := gateway.SetUserRoles(ctx, db, "default", bobID, []string{"viewer"}); err != nil {
		t.Fatal(err)
	}
	base1 := int32(1)
	_, err = propClient.ApproveAndApplyProposal(bffCtx(bobLogin.AccessToken, "m42-bob-stale"), &pb.ApproveAndApplyProposalRequest{
		ProposalId: p2.Proposal.ProposalId, BaseRevision: &base1, PlanHash: p2.Proposal.PlanHash,
	})
	if status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected Unauthenticated for Bob's stale token after role change, got %v", err)
	}
}
