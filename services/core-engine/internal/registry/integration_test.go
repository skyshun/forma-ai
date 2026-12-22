package registry

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

func TestRegistryIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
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
	exec := func(sql string, args ...any) {
		t.Helper()
		_, err := admin.Exec(ctx, sql, args...)
		check(err)
	}
	fixture := func(layer string) []byte {
		t.Helper()
		raw, err := os.ReadFile("../../../../examples/schemas/customer/" + layer + ".json")
		check(err)
		return raw
	}
	exec(`INSERT INTO forma_sys.sys_schemas
		(workspace_id, resource, display_name, data_schema, view_schema, action_schema)
		SELECT w, 'customers', $1::jsonb->>'displayName', $1::jsonb, $2::jsonb, $3::jsonb
		FROM (VALUES ('default'), ('east')) AS spaces(w)`, fixture("data"), fixture("view"), fixture("action"))

	var cache *redis.Client
	if addr := os.Getenv("FORMA_TEST_REDIS_ADDR"); addr != "" {
		cache = redis.NewClient(&redis.Options{Addr: addr})
		t.Cleanup(func() {
			if cache != nil {
				cache.Close()
			}
		})
		check(cache.Ping(ctx).Err())
	}
	reg, err := New(db, cache)
	check(err)
	const email, password = "registry@example.test", "test-only password"
	check(gateway.Bootstrap(ctx, db, email, []byte(password), "customers.phone"))
	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     strings.Repeat("02", 32),
		"CORE_AI_KEY":      strings.Repeat("03", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	check(err)
	guard := gateway.New(db, cfg)
	lis := bufconn.Listen(1 << 20)
	srv := grpc.NewServer(grpc.UnaryInterceptor(guard.Unary))
	pb.RegisterAuthServiceServer(srv, guard)
	pb.RegisterRegistryServiceServer(srv, reg)
	go srv.Serve(lis)
	defer srv.Stop()
	conn, err := grpc.NewClient("passthrough:///registry", grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }))
	check(err)
	defer conn.Close()
	auth := pb.NewAuthServiceClient(conn)
	client := pb.NewRegistryServiceClient(conn)
	bff := metadata.AppendToOutgoingContext(ctx, "x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
	login, err := auth.Login(bff, &pb.LoginRequest{Email: email, Password: password})
	check(err)
	human := metadata.AppendToOutgoingContext(bff, "authorization", "Bearer "+login.AccessToken)
	token, err := auth.IssueDelegation(human, &pb.IssueDelegationRequest{Scope: "catalog"})
	check(err)
	agent := metadata.AppendToOutgoingContext(ctx, "x-forma-service", "ai", "x-forma-service-key", keys["CORE_AI_KEY"],
		"authorization", "Bearer "+token.AccessToken)

	expect := func(err error, want codes.Code) {
		t.Helper()
		if status.Code(err) != want {
			t.Fatalf("expected %v, got %v", want, err)
		}
	}
	req := &pb.GetResourceSchemasRequest{Resource: "customers"}
	list := func(c context.Context, rev int32) {
		t.Helper()
		res, err := client.ListResources(c, &pb.ListResourcesRequest{})
		check(err)
		if rev == 0 && len(res.Resources) == 0 {
			return
		}
		if len(res.Resources) != 1 || res.Resources[0].Resource != req.Resource ||
			res.Resources[0].Revision != rev || res.Resources[0].DisplayName != "客户管理" {
			t.Fatalf("unexpected catalog: %v", res)
		}
	}
	get := func(c context.Context, rev int32, phone, actions bool) {
		t.Helper()
		res, err := client.GetResourceSchemas(c, req)
		check(err)
		if res.Resource != req.Resource || res.Revision != rev || !bytes.Contains(res.DataSchemaJson, []byte("full_name")) ||
			bytes.Contains(res.DataSchemaJson, []byte("phone")) != phone {
			t.Fatalf("unexpected revision or field visibility: %v", res)
		}
		var buttons struct{ Actions []json.RawMessage }
		check(json.Unmarshal(res.ActionSchemaJson, &buttons))
		if (len(buttons.Actions) > 0) != actions {
			t.Fatalf("unexpected action visibility: %s", res.ActionSchemaJson)
		}
		for _, layer := range [][]byte{res.DataSchemaJson, res.ViewSchemaJson, res.ActionSchemaJson} {
			var header struct {
				Resource string
				Revision int32
			}
			check(json.Unmarshal(layer, &header))
			if header.Resource != req.Resource || header.Revision != rev || (!phone && bytes.Contains(layer, []byte("phone"))) {
				t.Fatalf("stale or unauthorized schema: %s", layer)
			}
		}
	}
	_, err = client.ListResources(human, &pb.ListResourcesRequest{WorkspaceId: "east"})
	expect(err, codes.PermissionDenied)
	_, err = client.GetResourceSchemas(agent, &pb.GetResourceSchemasRequest{WorkspaceId: "east", Resource: "customers"})
	expect(err, codes.PermissionDenied)
	_, err = client.GetResourceSchemas(human, &pb.GetResourceSchemasRequest{Resource: "missing"})
	expect(err, codes.NotFound)
	list(human, 1)
	list(agent, 1)
	get(human, 1, true, true)
	get(agent, 1, true, false)

	// Keep both original tokens. Even a Redis hit must use the current grants.
	exec(`UPDATE forma_sys.sys_roles SET permissions=ARRAY['app:customers:read']`)
	var before int64
	if cache != nil {
		before = redisHits(t, ctx, cache)
	}
	get(human, 1, false, false)
	if cache != nil && redisHits(t, ctx, cache) <= before {
		t.Fatal("expected the warm read to hit Redis")
	}
	get(agent, 1, false, false)
	if cache != nil {
		// A structurally valid but tampered cache entry must not bypass a field grant.
		key := cacheKey("default", "customers", 1)
		original, err := cache.Get(ctx, key).Bytes()
		check(err)
		var layers []map[string]any
		check(json.Unmarshal(original, &layers))
		for _, field := range layers[0]["fields"].([]any) {
			delete(field.(map[string]any), "permissionKey")
		}
		forged, err := json.Marshal(layers)
		check(err)
		check(cache.Set(ctx, key, forged, time.Minute).Err())
		get(human, 1, false, false)
		repaired, err := cache.Get(ctx, key).Bytes()
		check(err)
		if !bytes.Equal(repaired, original) {
			t.Fatal("cache was not repaired from PG")
		}
	}
	exec(`UPDATE forma_sys.sys_roles SET permissions=ARRAY[]::text[]`)
	for _, c := range []context.Context{human, agent} {
		list(c, 0)
		_, err = client.GetResourceSchemas(c, req)
		expect(err, codes.PermissionDenied)
	}
	exec(`UPDATE forma_sys.sys_roles SET permissions=ARRAY['app:customers:read']`)
	exec(`UPDATE forma_sys.sys_schemas SET current_revision=2,
		data_schema=jsonb_set(data_schema,'{revision}','2'),
		view_schema=jsonb_set(view_schema,'{revision}','2'),
		action_schema=jsonb_set(action_schema,'{revision}','2') WHERE workspace_id='default'`)
	list(human, 2)
	get(human, 2, false, false)
	if cache != nil {
		count, err := cache.Exists(ctx, cacheKey("default", "customers", 1), cacheKey("default", "customers", 2)).Result()
		check(err)
		if count != 2 {
			t.Fatal("expected independent cache keys for both revisions")
		}
		check(cache.Close()) // Force cache errors without interrupting the Redis server.
		cache = nil
		get(agent, 2, false, false)
	}
	exec(`UPDATE forma_sys.sys_schemas SET current_revision=3 WHERE workspace_id='default'`)
	_, err = client.GetResourceSchemas(human, req)
	expect(err, codes.FailedPrecondition)
}

func redisHits(t *testing.T, ctx context.Context, cache *redis.Client) int64 {
	t.Helper()
	stats, err := cache.Info(ctx, "stats").Result()
	if err != nil {
		t.Fatal(err)
	}
	_, value, _ := strings.Cut(stats, "keyspace_hits:")
	var hits int64
	if _, err := fmt.Sscan(value, &hits); err != nil {
		t.Fatal(err)
	}
	return hits
}
