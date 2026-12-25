package models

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

func TestModelIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	expect := func(err error, want codes.Code) {
		t.Helper()
		if status.Code(err) != want {
			t.Fatalf("want %v got %v", want, err)
		}
	}
	admin := testdb.New(t)
	check(migrations.Run(ctx, admin))
	pc, err := pgxpool.ParseConfig(admin.Config().ConnString())
	check(err)
	pc.ConnConfig.Database = admin.Config().Database
	pc.AfterConnect = func(ctx context.Context, c *pgx.Conn) error { _, err := c.Exec(ctx, "SET ROLE forma_core"); return err }
	db, err := pgxpool.NewWithConfig(ctx, pc)
	check(err)
	defer db.Close()
	const email = "owner@example.test"
	const password = "test-only password"
	check(gateway.Bootstrap(ctx, db, email, []byte(password)))
	env := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32), "CORE_BFF_KEY": strings.Repeat("02", 32),
		"CORE_AI_KEY": strings.Repeat("03", 32), "CORE_MODEL_KEY": strings.Repeat("04", 32),
	}
	get := func(k string) string { return env[k] }
	cfg, err := gateway.LoadConfig(get)
	check(err)
	guard := gateway.New(db, cfg)
	lis := bufconn.Listen(1 << 20)
	server := grpc.NewServer(grpc.UnaryInterceptor(guard.Unary))
	pb.RegisterAuthServiceServer(server, guard)
	pb.RegisterModelServiceServer(server, New(db, get))
	go server.Serve(lis)
	defer server.Stop()
	conn, err := grpc.NewClient("passthrough:///models", grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }))
	check(err)
	defer conn.Close()
	auth := pb.NewAuthServiceClient(conn)
	api := pb.NewModelServiceClient(conn)
	bff := metadata.AppendToOutgoingContext(ctx, "x-forma-service", "bff", "x-forma-service-key", env["CORE_BFF_KEY"])
	login, err := auth.Login(bff, &pb.LoginRequest{Email: email, Password: password})
	check(err)
	human := metadata.AppendToOutgoingContext(bff, "authorization", "Bearer "+login.AccessToken)
	delegate := func(scope string) context.Context {
		token, err := auth.IssueDelegation(human, &pb.IssueDelegationRequest{Scope: scope})
		check(err)
		return metadata.AppendToOutgoingContext(ctx, "x-forma-service", "ai", "x-forma-service-key", env["CORE_AI_KEY"], "authorization", "Bearer "+token.AccessToken)
	}
	route, test := delegate("route"), delegate("model_test")
	const secret = "fixture-secret"
	const endpoint = "https://api.openai.com/v1"
	draft := &pb.SaveModelRequest{Name: "Test", BaseUrl: endpoint, ModelId: "model", ApiKey: secret, TimeoutSeconds: 5, Enabled: true}
	a, err := api.SaveModel(human, draft)
	check(err)
	b, err := api.SaveModel(human, draft)
	check(err)
	if a.Model.KeyMask != mask(secret) || a.Model.Version != 1 {
		t.Fatal("unexpected view")
	}
	_, err = api.SetDefaultModel(human, &pb.SetDefaultModelRequest{Id: a.Model.Id})
	check(err)
	draft.Id, draft.Version, draft.ApiKey, draft.Enabled = a.Model.Id, 1, "", false
	_, err = api.SaveModel(human, draft)
	expect(err, codes.FailedPrecondition)
	_, err = api.DeleteModel(human, &pb.DeleteModelRequest{Id: a.Model.Id, Version: 1})
	expect(err, codes.FailedPrecondition)
	draft.Enabled = true
	draft.BaseUrl = "https://generativelanguage.googleapis.com/v1beta/openai"
	_, err = api.SaveModel(human, draft)
	expect(err, codes.InvalidArgument)
	draft.BaseUrl = endpoint
	result := make(chan codes.Code, 2)
	for range 2 {
		go func() { _, err := api.SaveModel(human, draft); result <- status.Code(err) }()
	}
	x, y := <-result, <-result
	if !(x == codes.OK && y == codes.Aborted || x == codes.Aborted && y == codes.OK) {
		t.Fatal(x, y)
	}
	actual, err := api.ResolveModel(route, &pb.ResolveModelRequest{})
	check(err)
	if actual.ApiKey != secret || actual.Model.Version != 2 {
		t.Fatal("key not preserved")
	}
	_, err = api.ResolveModel(route, &pb.ResolveModelRequest{Id: b.Model.Id})
	expect(err, codes.PermissionDenied)
	_, err = api.ReportModelTest(test, &pb.ReportModelTestRequest{Id: a.Model.Id, Version: 2, Success: false})
	check(err)
	var clean bool
	check(admin.QueryRow(ctx, `SELECT NOT EXISTS (SELECT FROM forma_sys.sys_audit_logs WHERE metadata::text LIKE '%fixture-secret%')
        AND EXISTS (SELECT FROM forma_sys.sys_audit_logs WHERE metadata->>'result'='ConnectionFailed' AND target_id=$1)
        AND (SELECT count(DISTINCT key_ciphertext)=2 FROM forma_sys.sys_models)`, a.Model.Id).Scan(&clean))
	if !clean {
		t.Fatal("unexpected audit or ciphertext")
	}
	// Force an audit error after changing the default. Both row updates must roll back.
	_, err = admin.Exec(ctx, "REVOKE INSERT ON forma_sys.sys_audit_logs FROM forma_core")
	check(err)
	_, err = api.SetDefaultModel(human, &pb.SetDefaultModelRequest{Id: b.Model.Id})
	expect(err, codes.Unavailable)
	_, err = admin.Exec(ctx, "GRANT INSERT ON forma_sys.sys_audit_logs TO forma_core")
	check(err)
	actual, err = api.ResolveModel(route, &pb.ResolveModelRequest{})
	check(err)
	if actual.Model.Id != a.Model.Id {
		t.Fatal("default changed after failed audit")
	}
	_, err = admin.Exec(ctx, `UPDATE forma_sys.sys_roles SET code='reader', permissions=ARRAY['app:customers:read'] WHERE code IN ('super_admin','admin')`)
	check(err)
	_, err = api.ListModels(human, &pb.ListModelsRequest{})
	expect(err, codes.PermissionDenied)
	_, err = api.ResolveModel(test, &pb.ResolveModelRequest{Id: a.Model.Id})
	expect(err, codes.PermissionDenied)
}
