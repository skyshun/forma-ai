package gateway

import (
	"context"
	"net"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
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

func TestGatewayIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	admin := testdb.New(t)
	if err := migrations.Run(ctx, admin); err != nil {
		t.Fatal(err)
	}
	pc, err := pgxpool.ParseConfig(admin.Config().ConnString())
	if err != nil {
		t.Fatal(err)
	}
	pc.ConnConfig.Database = admin.Config().Database
	pc.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		_, err := c.Exec(ctx, "SET ROLE forma_core")
		return err
	}
	db, err := pgxpool.NewWithConfig(ctx, pc)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	email := "admin@example.test"
	password := "test-only password"
	if err := Bootstrap(ctx, db, email, []byte(password)); err != nil {
		t.Fatal(err)
	}
	if err := Bootstrap(ctx, db, email, []byte("different password")); err == nil {
		t.Fatal("reinitialized workspace")
	}

	cfg := config(t)
	handler := New(db, cfg)
	lis := bufconn.Listen(1 << 20)
	srv := grpc.NewServer(grpc.UnaryInterceptor(handler.Unary))
	pb.RegisterAuthServiceServer(srv, handler)
	pb.RegisterProposalServiceServer(srv, pb.UnimplementedProposalServiceServer{})
	pb.RegisterCrudServiceServer(srv, pb.UnimplementedCrudServiceServer{})
	pb.RegisterRegistryServiceServer(srv, pb.UnimplementedRegistryServiceServer{})
	go srv.Serve(lis)
	defer srv.Stop()
	conn, err := grpc.NewClient("passthrough:///test", grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	auth := pb.NewAuthServiceClient(conn)
	proposals := pb.NewProposalServiceClient(conn)
	caller := func(service, token string) context.Context {
		pairs := []string{"x-forma-service", service, "x-forma-service-key", cfg.services[service], "x-request-id", "integration-001"}
		if token != "" {
			pairs = append(pairs, "authorization", "Bearer "+token)
		}
		return metadata.NewOutgoingContext(ctx, metadata.Pairs(pairs...))
	}
	expect := func(err error, code codes.Code) {
		t.Helper()
		if status.Code(err) != code {
			t.Fatalf("expected %v, got %v", code, err)
		}
	}
	login := &pb.LoginRequest{Email: email, Password: password}
	_, err = auth.Login(ctx, login)
	expect(err, codes.Unauthenticated)
	wrongService := metadata.NewOutgoingContext(ctx, metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", cfg.services[ai]))
	_, err = auth.Login(wrongService, login)
	expect(err, codes.Unauthenticated)
	_, err = auth.Login(caller(ai, ""), login)
	expect(err, codes.PermissionDenied)
	_, err = auth.Login(caller(bff, ""), &pb.LoginRequest{Email: email, Password: "wrong password"})
	expect(err, codes.Unauthenticated)
	session, err := auth.Login(caller(bff, ""), login)
	expect(err, codes.OK)
	verify := &pb.VerifyTokenRequest{AccessToken: session.AccessToken}
	me, err := auth.VerifyToken(caller(bff, ""), verify)
	expect(err, codes.OK)
	if !me.Valid || me.WorkspaceId != workspace || len(me.Roles) != 1 || me.Roles[0] != "super_admin" {
		t.Fatal("bad principal")
	}
	human := caller(bff, session.AccessToken)
	check := &pb.CheckPermissionRequest{PermissionCode: "sys:schema:approve"}
	allowed, err := auth.CheckPermission(human, check)
	expect(err, codes.OK)
	if !allowed.Allowed {
		t.Fatal("admin denied")
	}
	sensitive, err := auth.CheckPermission(human, &pb.CheckPermissionRequest{PermissionCode: "field:customers.phone:read"})
	expect(err, codes.OK)
	if sensitive.Allowed {
		t.Fatal("unexpected sensitive field access")
	}
	_, err = auth.CheckPermission(human, &pb.CheckPermissionRequest{UserId: "other", PermissionCode: check.PermissionCode})
	expect(err, codes.PermissionDenied)
	_, err = auth.CheckPermission(human, &pb.CheckPermissionRequest{WorkspaceId: "other", PermissionCode: check.PermissionCode})
	expect(err, codes.PermissionDenied)
	_, err = proposals.ApproveAndApplyProposal(human, &pb.ApproveAndApplyProposalRequest{})
	expect(err, codes.Unimplemented)
	_, err = auth.IssueDelegation(human, &pb.IssueDelegationRequest{Scope: "approve"})
	expect(err, codes.PermissionDenied)
	delegation, err := auth.IssueDelegation(human, &pb.IssueDelegationRequest{Scope: "propose"})
	expect(err, codes.OK)
	agent := caller(ai, delegation.AccessToken)
	catalog, err := auth.IssueDelegation(human, &pb.IssueDelegationRequest{Scope: "catalog"})
	expect(err, codes.OK)
	catalogCtx := caller(ai, catalog.AccessToken)
	_, err = pb.NewRegistryServiceClient(conn).GetResourceSchemas(catalogCtx, &pb.GetResourceSchemasRequest{Resource: "customers"})
	expect(err, codes.Unimplemented)
	_, err = proposals.CreateProposal(catalogCtx, &pb.CreateProposalRequest{})
	expect(err, codes.PermissionDenied)
	_, err = pb.NewCrudServiceClient(conn).ListRecords(catalogCtx, &pb.ListRecordsRequest{Resource: "customers"})
	expect(err, codes.PermissionDenied)
	_, err = proposals.CreateProposal(agent, &pb.CreateProposalRequest{})
	expect(err, codes.Unimplemented)
	_, err = proposals.ApproveAndApplyProposal(agent, &pb.ApproveAndApplyProposalRequest{})
	expect(err, codes.PermissionDenied)
	_, err = proposals.RejectProposal(agent, &pb.RejectProposalRequest{})
	expect(err, codes.PermissionDenied)
	_, err = proposals.ApproveAndApplyProposal(caller(bff, delegation.AccessToken), &pb.ApproveAndApplyProposalRequest{})
	expect(err, codes.Unauthenticated)
	_, err = proposals.ApproveAndApplyProposal(caller(ai, session.AccessToken), &pb.ApproveAndApplyProposalRequest{})
	expect(err, codes.Unauthenticated)

	if _, err = admin.Exec(ctx, "UPDATE forma_sys.sys_roles SET permissions=ARRAY['app:customers:read']"); err != nil {
		t.Fatal(err)
	}
	allowed, err = auth.CheckPermission(human, check)
	expect(err, codes.OK)
	if allowed.Allowed {
		t.Fatal("revoked grant accepted")
	}
	crud := pb.NewCrudServiceClient(conn)
	_, err = crud.ListRecords(human, &pb.ListRecordsRequest{Resource: "customers"})
	expect(err, codes.Unimplemented)
	_, err = crud.ListRecords(human, &pb.ListRecordsRequest{Resource: "orders"})
	expect(err, codes.PermissionDenied)
	_, err = crud.CreateRecord(human, &pb.CreateRecordRequest{Resource: "customers"})
	expect(err, codes.PermissionDenied)
	_, err = proposals.ApproveAndApplyProposal(human, &pb.ApproveAndApplyProposalRequest{})
	expect(err, codes.PermissionDenied)
	_, err = proposals.CreateProposal(agent, &pb.CreateProposalRequest{})
	expect(err, codes.PermissionDenied)
	// Disabling the sole active super_admin must be rejected (M5-02 anti-lockout).
	if err = SetEnabled(ctx, db, email, false); err == nil {
		t.Fatal("disabled the last active super_admin")
	}
	// Add a backup active super_admin so disabling/re-enabling `email` can be verified without lockout.
	if _, err = admin.Exec(ctx, `
		WITH u AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,'backup-sa@example.test',password_hash,'Backup SuperAdmin'
			FROM forma_sys.sys_users WHERE lower(email)=$1 RETURNING id
		), r AS (
			SELECT id FROM forma_sys.sys_roles WHERE workspace_id=$2 AND code='super_admin'
		)
		INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
		SELECT $2, u.id, r.id FROM u CROSS JOIN r`, email, workspace); err != nil {
		t.Fatal(err)
	}
	if err = SetEnabled(ctx, db, email, false); err != nil {
		t.Fatal(err)
	}
	_, err = auth.VerifyToken(caller(bff, ""), verify)
	expect(err, codes.Unauthenticated)
	_, err = auth.Login(caller(bff, ""), login)
	expect(err, codes.Unauthenticated)
	if err = SetEnabled(ctx, db, email, true); err != nil {
		t.Fatal(err)
	}
	_, err = auth.VerifyToken(caller(bff, ""), verify)
	expect(err, codes.Unauthenticated)
	_, err = auth.Login(caller(bff, ""), login)
	expect(err, codes.OK)

	var rejects, leaks int
	if err = admin.QueryRow(ctx, `SELECT count(*) FILTER (WHERE request_id='integration-001' AND metadata->>'result'='PermissionDenied'),
 count(*) FILTER (WHERE strpos(a::text,$1)>0 OR strpos(a::text,$2)>0 OR strpos(a::text,$3)>0)
 FROM forma_sys.sys_audit_logs a`, password, session.AccessToken, email).Scan(&rejects, &leaks); err != nil || rejects < 5 || leaks != 0 {
		t.Fatal(rejects, leaks, err)
	}
	if _, err = db.Exec(ctx, "DELETE FROM forma_sys.sys_audit_logs"); err == nil {
		t.Fatal("audit deletion allowed")
	}
	if _, err = admin.Exec(ctx, "REVOKE INSERT ON forma_sys.sys_audit_logs FROM forma_core"); err != nil {
		t.Fatal(err)
	}
	if SetEnabled(ctx, db, email, false) == nil {
		t.Fatal("committed without audit")
	}
	var active bool
	if err = admin.QueryRow(ctx, "SELECT status='active' FROM forma_sys.sys_users WHERE lower(email)=$1", email).Scan(&active); err != nil || !active {
		t.Fatal("failed to roll back", err)
	}
	_, err = auth.Login(caller(bff, ""), login)
	expect(err, codes.Unavailable)
}
