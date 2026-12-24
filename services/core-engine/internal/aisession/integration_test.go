package aisession

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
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

func TestSessionIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	expect := func(err error, code codes.Code) {
		t.Helper()
		if status.Code(err) != code {
			t.Fatalf("expected %v, got %v", code, err)
		}
	}
	admin := testdb.New(t)
	check(migrations.Run(ctx, admin))
	pc, err := pgxpool.ParseConfig(admin.Config().ConnString())
	check(err)
	pc.ConnConfig.Database = admin.Config().Database
	pc.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		_, err := c.Exec(ctx, "SET ROLE forma_core")
		return err
	}
	db, err := pgxpool.NewWithConfig(ctx, pc)
	check(err)
	defer db.Close()
	const password = "test-only password"
	check(gateway.Bootstrap(ctx, db, "owner@example.test", []byte(password)))
	exec := func(sql string) {
		t.Helper()
		_, err := admin.Exec(ctx, sql)
		check(err)
	}
	exec(`INSERT INTO forma_sys.sys_users (email,password_hash,display_name)
		SELECT 'other@example.test',password_hash,'other' FROM forma_sys.sys_users;
		INSERT INTO forma_sys.sys_user_roles (workspace_id,user_id,role_id)
		SELECT u.workspace_id,u.id,r.id FROM forma_sys.sys_users u CROSS JOIN forma_sys.sys_roles r
		WHERE u.email='other@example.test';
		INSERT INTO forma_sys.sys_schemas (resource,display_name,data_schema,view_schema,action_schema)
		VALUES ('customers','Customers','{}','{}','{}')`)
	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     strings.Repeat("02", 32),
		"CORE_AI_KEY":      strings.Repeat("03", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	check(err)
	guard := gateway.New(db, cfg)
	sessions := New(db)
	lis := bufconn.Listen(1 << 20)
	srv := grpc.NewServer(grpc.UnaryInterceptor(guard.Unary))
	pb.RegisterAuthServiceServer(srv, guard)
	pb.RegisterAiSessionServiceServer(srv, sessions)
	go srv.Serve(lis)
	defer srv.Stop()
	conn, err := grpc.NewClient("passthrough:///sessions", grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }))
	check(err)
	defer conn.Close()
	auth := pb.NewAuthServiceClient(conn)
	client := pb.NewAiSessionServiceClient(conn)
	delegate := func(email, scope string) context.Context {
		t.Helper()
		bff := metadata.AppendToOutgoingContext(ctx, "x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
		login, err := auth.Login(bff, &pb.LoginRequest{Email: email, Password: password})
		check(err)
		human := metadata.AppendToOutgoingContext(bff, "authorization", "Bearer "+login.AccessToken)
		token, err := auth.IssueDelegation(human, &pb.IssueDelegationRequest{Scope: scope})
		check(err)
		return metadata.AppendToOutgoingContext(ctx, "x-forma-service", "ai", "x-forma-service-key", keys["CORE_AI_KEY"],
			"authorization", "Bearer "+token.AccessToken, "x-request-id", "test-session")
	}
	owner, other := delegate("owner@example.test", "route"), delegate("other@example.test", "route")
	generator := delegate("owner@example.test", "generate")
	res, err := client.CreateSession(owner, &pb.CreateSessionRequest{})
	check(err)
	id := res.Session.SessionId
	if id == "" || !res.Session.CanPropose || res.Session.Status != "open" || res.Session.LastSeq != 0 {
		t.Fatal(res)
	}
	get := &pb.GetSessionRequest{SessionId: id}
	closeReq := &pb.CloseSessionRequest{SessionId: id}
	query := &pb.AppendTurnRequest{SessionId: id, Intent: "query", Resource: "customers"}
	_, err = client.GetSession(other, get)
	expect(err, codes.NotFound)
	_, err = client.AppendTurn(other, query)
	expect(err, codes.NotFound)
	_, err = client.CloseSession(other, closeReq)
	expect(err, codes.NotFound)
	_, err = client.AppendTurn(owner, &pb.AppendTurnRequest{SessionId: id, Intent: "approve"})
	expect(err, codes.InvalidArgument)
	_, err = client.AppendTurn(owner, &pb.AppendTurnRequest{SessionId: id, Intent: "query", Resource: "unpublished"})
	expect(err, codes.PermissionDenied)
	// Simultaneous routing attempts on a single context cannot both commit.
	results := make(chan codes.Code, 2)
	for range 2 {
		go func() {
			_, err := client.AppendTurn(owner, query)
			results <- status.Code(err)
		}()
	}
	a, b := <-results, <-results
	if !(a == codes.OK && b == codes.Aborted || a == codes.Aborted && b == codes.OK) {
		t.Fatal(a, b)
	}
	stored, err := client.GetSession(generator, get)
	check(err)
	if stored.Session.LastSeq != 2 || stored.Session.LastResource != "customers" || stored.Session.LastIntent != "query" {
		t.Fatal(stored)
	}
	_, err = client.GetSession(delegate("other@example.test", "generate"), get)
	expect(err, codes.NotFound)
	_, err = client.CloseSession(generator, closeReq)
	expect(err, codes.PermissionDenied)
	_, err = client.AppendTurn(generator, &pb.AppendTurnRequest{SessionId: id, ExpectedSeq: 2, Intent: "change"})
	expect(err, codes.PermissionDenied)
	var count int
	check(admin.QueryRow(ctx, `SELECT count(*) FROM forma_sys.sys_ai_messages WHERE request_id='test-session'
		AND ((seq=1 AND role='user' AND content='{}') OR
		     (seq=2 AND role='assistant' AND content='{"intent":"query","resource":"customers"}'))`).Scan(&count))
	if count != 2 {
		t.Fatal("unexpected message storage", count)
	}
	exec("UPDATE forma_sys.sys_roles SET permissions=ARRAY['app:orders:read']")
	_, err = client.GetSession(generator, get)
	expect(err, codes.PermissionDenied)
	stored, err = client.GetSession(owner, get)
	check(err)
	if stored.Session.CanPropose || stored.Session.LastResource != "" || stored.Session.LastIntent != "" {
		t.Fatal("leaked revoked context", stored)
	}
	query.ExpectedSeq = 2
	_, err = client.AppendTurn(owner, query)
	expect(err, codes.PermissionDenied)
	_, err = client.AppendTurn(owner, &pb.AppendTurnRequest{SessionId: id, ExpectedSeq: 2, Intent: "change"})
	expect(err, codes.PermissionDenied)
	closed, err := client.CloseSession(owner, closeReq)
	check(err)
	if closed.Session.Status != "closed" {
		t.Fatal(closed)
	}
	_, err = client.AppendTurn(owner, &pb.AppendTurnRequest{SessionId: id, ExpectedSeq: 2, Intent: "refuse"})
	expect(err, codes.FailedPrecondition)
	exec("UPDATE forma_sys.sys_ai_sessions SET expires_at=now()-interval '1 minute'")
	_, err = client.GetSession(owner, get)
	expect(err, codes.NotFound)
	active, err := client.CreateSession(other, &pb.CreateSessionRequest{})
	check(err)
	check(sessions.cleanup(ctx))
	_, err = client.GetSession(other, &pb.GetSessionRequest{SessionId: active.Session.SessionId})
	check(err)
	var clean bool
	check(admin.QueryRow(ctx, `SELECT NOT EXISTS (SELECT FROM forma_sys.sys_ai_messages)
		AND NOT EXISTS (SELECT FROM forma_sys.sys_ai_sessions WHERE id=$1::uuid)
		AND EXISTS (SELECT FROM forma_sys.sys_audit_logs WHERE target_id=$1::uuid::text)`, id).Scan(&clean))
	if !clean {
		t.Fatal("expired data retained or audit lost")
	}
}
