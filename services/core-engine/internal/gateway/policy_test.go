package gateway

import (
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

func config(t *testing.T) Config {
	t.Helper()
	values := map[string]string{"JWT_ED25519_SEED": strings.Repeat("01", 32), "CORE_BFF_KEY": strings.Repeat("02", 32), "CORE_AI_KEY": strings.Repeat("03", 32)}
	cfg, err := LoadConfig(func(key string) string { return values[key] })
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestSigningBoundaries(t *testing.T) {
	cfg := config(t)
	if _, err := LoadConfig(func(string) string { return "" }); err == nil {
		t.Fatal("empty keys")
	}
	if _, err := LoadConfig(func(name string) string {
		if name == "JWT_ACCESS_TTL_SECONDS" {
			return "900"
		}
		return strings.Repeat("ab", 32)
	}); err == nil {
		t.Fatal("shared keys")
	}
	for _, tc := range []struct {
		name, service, scope, audience string
		ttl                            time.Duration
		valid                          bool
	}{
		{"human", bff, "human", bff, time.Minute, true},
		{"expired", bff, "human", bff, -time.Minute, false},
		{"other service", bff, "human", ai, time.Minute, false},
		{"wrong audience", ai, "catalog", bff, time.Minute, false},
		{"no human delegation", ai, "human", ai, time.Minute, false},
		{"unsupported scope", ai, "approve", ai, time.Minute, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			token, err := cfg.issue("user", 1, tc.service, tc.scope, time.Now().Add(tc.ttl))
			if err != nil {
				t.Fatal(err)
			}
			if _, err = cfg.verify(token, tc.audience); (err == nil) != tc.valid {
				t.Fatal(err)
			}
			if _, err = cfg.verify(token+"x", tc.audience); err == nil {
				t.Fatal("invalid signature accepted")
			}
		})
	}
}

func TestDefaultDeny(t *testing.T) {
	p := Principal{Service: bff, Scope: "human", Permissions: []string{"app:customers:read", "app:customers:update", "app:orders:export", "invalid"}}
	if !p.authorize(&pb.ListRecordsRequest{Resource: "customers"}) || p.authorize(&pb.DeleteRecordRequest{Resource: "customers"}) ||
		p.authorize(&pb.ListRecordsRequest{Resource: "orders"}) || p.authorize(&pb.GetResourceSchemasRequest{Resource: "customers", WorkspaceId: "east"}) ||
		p.Allows("app:orders:export") || p.Allows("invalid") || p.authorize(&pb.RejectProposalRequest{}) {
		t.Fatal("unexpected table permissions")
	}
	for _, op := range []string{"read", "filter", "sort", "aggregate", "update", "export"} {
		if p.AllowsField("customers", op, "customers.phone") {
			t.Fatal("sensitive field allowed", op)
		}
	}
	p.Permissions = append(p.Permissions, "field:customers.phone:read")
	if !p.AllowsField("customers", "filter", "customers.phone") || p.AllowsField("customers", "update", "customers.phone") {
		t.Fatal("field access")
	}
	p.Permissions = adminPermissions
	if p.AllowsField("customers", "read", "customers.phone") {
		t.Fatal("bootstrap must not grant sensitive fields")
	}
	p.Permissions = append(p.Permissions, "field:customers.phone:read")
	if !p.AllowsField("customers", "export", "customers.phone") || p.AllowsField("customers", "read", "customers.secret") ||
		p.Allows("app:sys_users:read") || p.Allows("app:*:read") || p.Allows("app:customers:unknown") {
		t.Fatal("wildcard scope")
	}
	p.Service = ai
	p.Scope = "catalog"
	if p.authorize(&pb.ListRecordsRequest{Resource: "customers"}) || p.authorize(&pb.ApproveAndApplyProposalRequest{}) || !p.authorize(&pb.GetResourceSchemasRequest{Resource: "customers"}) {
		t.Fatal("catalog access")
	}
}
