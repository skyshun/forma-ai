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

func TestRouteDelegation(t *testing.T) {
	p := Principal{Service: ai, Scope: "route", Permissions: adminPermissions}
	for _, req := range []any{&pb.CreateSessionRequest{}, &pb.GetSessionRequest{}, &pb.AppendTurnRequest{}, &pb.CloseSessionRequest{}} {
		for _, principal := range []Principal{
			{Service: bff, Scope: "human", Permissions: adminPermissions},
			{Service: ai, Scope: "catalog", Permissions: adminPermissions},
			{Service: ai, Scope: "propose", Permissions: adminPermissions},
		} {
			if principal.authorize(req) {
				t.Fatalf("scope %s accepted for %T", principal.Scope, req)
			}
		}
		if !p.authorize(req) {
			t.Fatalf("route denied for %T", req)
		}
	}
	if !p.authorize(&pb.ListResourcesRequest{}) || !p.authorize(&pb.GetResourceSchemasRequest{Resource: "customers"}) ||
		p.AllowsField("customers", "read", "customers.phone") {
		t.Fatal("unexpected route catalog permissions")
	}
	for _, req := range []any{
		&pb.ListRecordsRequest{Resource: "customers"}, &pb.CreateRecordRequest{Resource: "customers"},
		&pb.UpdateRecordRequest{Resource: "customers"}, &pb.DeleteRecordRequest{Resource: "customers"},
		&pb.CreateProposalRequest{}, &pb.ApproveAndApplyProposalRequest{}, &pb.RejectProposalRequest{},
		&pb.CreateRollbackProposalRequest{Resource: "customers"}, &pb.GetProposalRequest{},
		&pb.IssueDelegationRequest{Scope: "propose"}, &pb.CheckPermissionRequest{},
	} {
		if p.authorize(req) {
			t.Fatalf("route accepted for %T", req)
		}
	}
}

func TestGenerateDelegation(t *testing.T) {
	issue := &pb.IssueDelegationRequest{Scope: "generate"}
	human := Principal{Service: bff, Scope: "human", Permissions: []string{"sys:schema:propose"}}
	reader := Principal{Service: bff, Scope: "human", Permissions: []string{"app:*:read"}}
	if !human.authorize(issue) || reader.authorize(issue) {
		t.Fatal("generation requires a human with the proposal grant")
	}
	generator := Principal{Service: ai, Scope: "generate", Roles: []string{"admin"}, Permissions: adminPermissions}
	revoked := generator
	revoked.Permissions = reader.Permissions
	for _, req := range []any{
		&pb.GetSessionRequest{}, &pb.ListResourcesRequest{}, &pb.GetResourceSchemasRequest{Resource: "customers"},
		&pb.ResolveModelRequest{}, &pb.CreateProposalRequest{},
	} {
		if !generator.authorize(req) || revoked.authorize(req) {
			t.Fatalf("generation grant not enforced for %T", req)
		}
	}
	for _, req := range []any{
		issue, &pb.CreateSessionRequest{}, &pb.AppendTurnRequest{}, &pb.CloseSessionRequest{},
		&pb.ResolveModelRequest{Id: "non-default"}, &pb.ListModelsRequest{}, &pb.ReportModelTestRequest{},
		&pb.ApproveAndApplyProposalRequest{}, &pb.RejectProposalRequest{}, &pb.GetProposalRequest{},
		&pb.CreateRollbackProposalRequest{Resource: "customers"}, &pb.ListRecordsRequest{Resource: "customers"},
		&pb.CreateRecordRequest{Resource: "customers"}, &pb.UpdateRecordRequest{Resource: "customers"},
		&pb.DeleteRecordRequest{Resource: "customers"},
	} {
		if generator.authorize(req) {
			t.Fatalf("generation accepted %T", req)
		}
	}
	generator.Permissions = human.Permissions
	if generator.authorize(&pb.GetResourceSchemasRequest{Resource: "customers"}) {
		t.Fatal("proposal grant gave implicit read access")
	}
}

func TestQueryDelegation(t *testing.T) {
	issue := &pb.IssueDelegationRequest{Scope: "query"}
	readerHuman := Principal{Service: bff, Scope: "human", Permissions: []string{"app:customers:read"}}
	if !readerHuman.authorize(issue) {
		t.Fatal("human reader should be able to issue query delegation")
	}
	querier := Principal{Service: ai, Scope: "query", Permissions: []string{"app:customers:read", "app:customers:ai_query"}}
	for _, req := range []any{
		&pb.GetSessionRequest{}, &pb.ListResourcesRequest{}, &pb.GetResourceSchemasRequest{Resource: "customers"},
		&pb.ResolveModelRequest{}, &pb.ExecuteReadQueryRequest{Resource: "customers"},
	} {
		if !querier.authorize(req) {
			t.Fatalf("query delegation denied for %T", req)
		}
	}
	// M5-04 A05: page read without ai_query denies ExecuteReadQuery; ai_query without read also denies!
	pageOnly := Principal{Service: ai, Scope: "query", Permissions: []string{"app:customers:read"}}
	aiOnly := Principal{Service: ai, Scope: "query", Permissions: []string{"app:customers:ai_query"}}
	if pageOnly.authorize(&pb.ExecuteReadQueryRequest{Resource: "customers"}) {
		t.Fatal("ExecuteReadQuery must be denied without app:customers:ai_query")
	}
	if aiOnly.authorize(&pb.ExecuteReadQueryRequest{Resource: "customers"}) {
		t.Fatal("ExecuteReadQuery must be denied without app:customers:read")
	}
	if querier.authorize(&pb.ExecuteReadQueryRequest{Resource: "orders"}) ||
		querier.authorize(&pb.ExecuteReadQueryRequest{Resource: "sys_users"}) ||
		querier.AllowsField("customers", "read", "customers.phone") {
		t.Fatal("query delegation exceeded table or field grants")
	}
	for _, req := range []any{
		issue, &pb.CreateSessionRequest{}, &pb.AppendTurnRequest{}, &pb.CloseSessionRequest{},
		&pb.ResolveModelRequest{Id: "non-default"}, &pb.ListModelsRequest{}, &pb.ReportModelTestRequest{},
		&pb.CreateProposalRequest{}, &pb.ApproveAndApplyProposalRequest{}, &pb.RejectProposalRequest{},
		&pb.CreateRollbackProposalRequest{Resource: "customers"}, &pb.GetProposalRequest{},
		&pb.ListRecordsRequest{Resource: "customers"}, &pb.CreateRecordRequest{Resource: "customers"},
		&pb.UpdateRecordRequest{Resource: "customers"}, &pb.DeleteRecordRequest{Resource: "customers"},
	} {
		if querier.authorize(req) {
			t.Fatalf("query delegation accepted %T", req)
		}
	}
	for _, other := range []Principal{
		{Service: bff, Scope: "human", Permissions: adminPermissions},
		{Service: ai, Scope: "route", Permissions: adminPermissions},
		{Service: ai, Scope: "generate", Permissions: adminPermissions},
		{Service: ai, Scope: "catalog", Permissions: adminPermissions},
	} {
		if other.authorize(&pb.ExecuteReadQueryRequest{Resource: "customers"}) {
			t.Fatalf("non-query scope %s accepted for ExecuteReadQuery", other.Scope)
		}
	}
}

func TestExportDelegation(t *testing.T) {
	digest := strings.Repeat("a", 64)
	issue := &pb.IssueDelegationRequest{
		Scope: "export", Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2, FilterHash: digest,
	}
	exporterHuman := Principal{Service: bff, Scope: "human", Permissions: []string{"app:customers:read", "app:customers:export"}}
	readerOnly := Principal{Service: bff, Scope: "human", Permissions: []string{"app:customers:read"}}
	exportWithoutRead := Principal{Service: bff, Scope: "human", Permissions: []string{"app:customers:export"}}
	if !exporterHuman.authorize(issue) || readerOnly.authorize(issue) || exportWithoutRead.authorize(issue) {
		t.Fatal("export delegation issuance requires human with read and export grants")
	}
	if exporterHuman.authorize(&pb.IssueDelegationRequest{Scope: "export", Resource: "customers", ActionId: "export_excel", ExpectedRevision: 0, FilterHash: digest}) ||
		exporterHuman.authorize(&pb.IssueDelegationRequest{Scope: "export", Resource: "customers", ActionId: "export_excel", ExpectedRevision: 1, FilterHash: "short"}) ||
		exporterHuman.authorize(&pb.IssueDelegationRequest{Scope: "route", Resource: "customers"}) {
		t.Fatal("invalid delegation bindings accepted")
	}

	exporter := Principal{
		Service: ai, Scope: "export",
		Permissions: []string{"app:customers:read", "app:customers:export", "app:orders:read", "app:orders:export", "field:customers.phone:read"},
		Export:      &ExportBinding{Resource: "customers", ActionID: "export_excel", Revision: 2, Filter: digest},
	}
	okReq := &pb.StreamExportRequest{Resource: "customers", ActionId: "export_excel", ExpectedRevision: 2}
	if !exporter.AuthorizeExport(okReq) || !exporter.AllowsField("customers", "export", "customers.phone") {
		t.Fatal("bound export request should be authorized")
	}
	for _, bad := range []*pb.StreamExportRequest{
		{Resource: "orders", ActionId: "export_excel", ExpectedRevision: 2},
		{Resource: "customers", ActionId: "other_export", ExpectedRevision: 2},
		{Resource: "customers", ActionId: "export_excel", ExpectedRevision: 1},
	} {
		if exporter.AuthorizeExport(bad) {
			t.Fatalf("mismatched export request accepted: %+v", bad)
		}
	}
	for _, req := range []any{
		&pb.GetSessionRequest{}, &pb.ListResourcesRequest{}, &pb.GetResourceSchemasRequest{Resource: "customers"},
		&pb.ResolveModelRequest{}, &pb.ExecuteReadQueryRequest{Resource: "customers"},
		&pb.CreateProposalRequest{}, &pb.ListRecordsRequest{Resource: "customers"},
	} {
		if exporter.authorize(req) {
			t.Fatalf("export delegation accepted %T", req)
		}
	}
	cfg := config(t)
	tok, err := cfg.issueBound("u1", 1, ai, "export", time.Now().Add(time.Minute), exporter.Export)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := cfg.verify(tok, ai)
	if err != nil || verified.Resource != "customers" || verified.ActionID != "export_excel" || verified.Revision != 2 || verified.Filter != digest {
		t.Fatalf("bound export token claims mismatch: %+v %v", verified, err)
	}
	unbound, err := cfg.issue("u1", 1, ai, "export", time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.verify(unbound, ai); err == nil {
		t.Fatal("unbound export token must be rejected")
	}
}
