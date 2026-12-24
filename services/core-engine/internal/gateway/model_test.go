package gateway

import (
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

func TestModelAuthority(t *testing.T) {
	admin := Principal{Service: bff, Scope: "human", Roles: []string{"admin"}}
	member := Principal{Service: bff, Scope: "human", Permissions: adminPermissions}
	route := Principal{Service: ai, Scope: "route"}
	tester := Principal{Service: ai, Scope: "model_test", Roles: []string{"admin"}}
	for _, r := range []any{
		&pb.ListModelsRequest{}, &pb.SaveModelRequest{}, &pb.DeleteModelRequest{},
		&pb.SetDefaultModelRequest{}, &pb.IssueDelegationRequest{Scope: "model_test"},
	} {
		if !admin.authorize(r) || member.authorize(r) || route.authorize(r) || tester.authorize(r) {
			t.Fatalf("management boundary %T", r)
		}
	}
	effective := &pb.ResolveModelRequest{}
	selected := &pb.ResolveModelRequest{Id: "config"}
	report := &pb.ReportModelTestRequest{}
	if !route.authorize(effective) || route.authorize(selected) || route.authorize(report) ||
		tester.authorize(effective) || !tester.authorize(selected) || !tester.authorize(report) {
		t.Fatal("invalid model scope")
	}
	for _, p := range []Principal{admin, member, {Service: ai, Scope: "model_test"},
		{Service: ai, Scope: "catalog", Roles: admin.Roles}, {Service: ai, Scope: "propose", Roles: admin.Roles}} {
		if p.authorize(effective) || p.authorize(selected) || p.authorize(report) {
			t.Fatalf("unexpected model access for %s", p.Scope)
		}
	}
	if tester.authorize(&pb.ListResourcesRequest{}) || tester.authorize(&pb.CreateSessionRequest{}) || tester.authorize(&pb.CreateProposalRequest{}) {
		t.Fatal("test delegation exceeded scope")
	}
}
