package gateway

import (
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

func TestM705G06ModelGatewayAuthorizationAndKeyIsolation(t *testing.T) {
	cfgID := "11111111-1111-4111-8111-111111111111"

	completeRoute := &pb.CompleteRequest{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE}
	completeQuery := &pb.CompleteRequest{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_QUERY}
	completeGen := &pb.CompleteRequest{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_GENERATE}
	completeRepair := &pb.CompleteRequest{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_REPAIR}
	completeUnspecified := &pb.CompleteRequest{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_UNSPECIFIED}

	streamRoute := &pb.StreamCompleteRequest{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE}
	streamQuery := &pb.StreamCompleteRequest{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_QUERY}
	probeValid := &pb.ProbeModelRequest{ModelConfigId: cfgID}
	probeEmpty := &pb.ProbeModelRequest{}

	// 1. Valid AI gateway & legacy AI principals per delegation scope.
	for _, svc := range []string{ai, aiGateway} {
		routeP := Principal{Service: svc, Scope: "route"}
		queryP := Principal{Service: svc, Scope: "query", Permissions: []string{"app:customers:read", "app:customers:ai_query"}}
		genP := Principal{Service: svc, Scope: "generate", Permissions: []string{"sys:schema:propose"}}
		genNoPerm := Principal{Service: svc, Scope: "generate", Permissions: []string{"app:customers:read"}}
		testerAdmin := Principal{Service: svc, Scope: "model_test", Roles: []string{"admin"}}
		testerManage := Principal{Service: svc, Scope: "model_test", Permissions: []string{"sys:model:manage"}}
		testerOrdinary := Principal{Service: svc, Scope: "model_test", Permissions: []string{"app:customers:read"}}

		// Route delegation: only ROUTE tasks.
		if !routeP.authorize(completeRoute) || !routeP.authorize(streamRoute) {
			t.Fatalf("%s route principal must authorize route inference", svc)
		}
		for _, deniedReq := range []any{completeQuery, completeGen, completeRepair, completeUnspecified, streamQuery, probeValid, probeEmpty} {
			if routeP.authorize(deniedReq) {
				t.Fatalf("%s route principal unexpectedly authorized %T", svc, deniedReq)
			}
		}

		// Query delegation: QUERY + REPAIR only; cannot specify model via ProbeModel.
		if !queryP.authorize(completeQuery) || !queryP.authorize(completeRepair) || !queryP.authorize(streamQuery) {
			t.Fatalf("%s query principal must authorize query/repair inference", svc)
		}
		for _, deniedReq := range []any{completeRoute, completeGen, completeUnspecified, probeValid} {
			if queryP.authorize(deniedReq) {
				t.Fatalf("%s query principal unexpectedly authorized %T", svc, deniedReq)
			}
		}

		// Generate delegation: requires sys:schema:propose for GENERATE + REPAIR.
		if !genP.authorize(completeGen) || !genP.authorize(completeRepair) {
			t.Fatalf("%s generate principal with sys:schema:propose must authorize generate/repair", svc)
		}
		if genNoPerm.authorize(completeGen) || genNoPerm.authorize(completeRepair) {
			t.Fatalf("%s generate principal without sys:schema:propose must be denied", svc)
		}
		if genP.authorize(probeValid) || genP.authorize(completeRoute) {
			t.Fatalf("%s generate principal must not authorize probe or route", svc)
		}

		// Model test delegation: ONLY admin/super_admin/sys:model:manage + non-empty config ID,
		// and NEVER Complete or StreamComplete (no business prompts via model_test).
		if !testerAdmin.authorize(probeValid) || !testerManage.authorize(probeValid) {
			t.Fatalf("%s admin model_test principal must authorize ProbeModel", svc)
		}
		if testerAdmin.authorize(probeEmpty) {
			t.Fatalf("%s model_test must reject empty model_config_id", svc)
		}
		if testerOrdinary.authorize(probeValid) {
			t.Fatalf("%s ordinary user with model_test scope must be denied ProbeModel", svc)
		}
		for _, deniedReq := range []any{completeRoute, completeQuery, completeGen, completeRepair, streamRoute} {
			if testerAdmin.authorize(deniedReq) {
				t.Fatalf("%s model_test principal must never authorize %T", svc, deniedReq)
			}
		}

		// Admin chat delegations NEVER gain M5 AdminService or M6 CopilotThreadService capabilities.
		adminChat := Principal{Service: svc, Scope: "route", Roles: []string{"super_admin"}, Permissions: superAdminPermissions}
		for _, forbidden := range []any{
			&pb.ListUsersRequest{},
			&pb.AssignUserRolesRequest{UserId: "u1"},
			&pb.ChangePrivilegedRoleRequest{},
			&pb.ListModelsRequest{},
			&pb.SaveModelRequest{},
			&pb.GetModelRoutingPolicyRequest{},
			&pb.SaveModelRoutingPolicyRequest{},
			&pb.ListCopilotThreadsRequest{},
		} {
			if adminChat.authorize(forbidden) {
				t.Fatalf("%s super_admin chat delegation unexpectedly authorized %T", svc, forbidden)
			}
		}
	}

	// 2. Human BFF callers and non-inference AI scopes cannot invoke ModelGatewayService.
	humanSuperAdmin := Principal{Service: bff, Scope: "human", Roles: []string{"super_admin"}, Permissions: superAdminPermissions}
	humanOrdinary := Principal{Service: bff, Scope: "human", Permissions: []string{"app:customers:read"}}
	catalogAI := Principal{Service: aiGateway, Scope: "catalog", Roles: []string{"super_admin"}}
	proposeAI := Principal{Service: aiGateway, Scope: "propose", Permissions: []string{"sys:schema:propose"}}
	exportAI := Principal{Service: aiGateway, Scope: "export", Export: &ExportBinding{Resource: "customers"}}
	for _, p := range []Principal{humanSuperAdmin, humanOrdinary, catalogAI, proposeAI, exportAI} {
		for _, req := range []any{completeRoute, completeQuery, completeGen, completeRepair, streamRoute, probeValid} {
			if p.authorize(req) {
				t.Fatalf("caller (%s/%s) unexpectedly authorized %T", p.Service, p.Scope, req)
			}
		}
	}
	// Ordinary human cannot issue a model_test delegation or manage model routing policy.
	if humanOrdinary.authorize(&pb.IssueDelegationRequest{Scope: "model_test"}) {
		t.Fatal("ordinary user must not be allowed to issue model_test delegation")
	}
	if humanOrdinary.authorize(&pb.GetModelRoutingPolicyRequest{}) || humanOrdinary.authorize(&pb.SaveModelRoutingPolicyRequest{}) {
		t.Fatal("ordinary user must not be allowed to read or modify model routing policy")
	}
	if !humanSuperAdmin.authorize(&pb.GetModelRoutingPolicyRequest{}) || !humanSuperAdmin.authorize(&pb.SaveModelRoutingPolicyRequest{}) {
		t.Fatal("human admin must be allowed to read and save model routing policy")
	}

	// 3. Key isolation: ai_gateway NEVER receives plaintext API keys from ResolveModel,
	// even while legacy ResolveModel is still enabled during the canary window.
	resolveDefault := &pb.ResolveModelRequest{}
	resolveSelected := &pb.ResolveModelRequest{Id: cfgID}
	legacyRoute := Principal{Service: ai, Scope: "route"}
	legacyTester := Principal{Service: ai, Scope: "model_test", Roles: []string{"admin"}}
	gatewayRoute := Principal{Service: aiGateway, Scope: "route"}
	gatewayTester := Principal{Service: aiGateway, Scope: "model_test", Roles: []string{"admin"}}

	if !legacyRoute.authorize(resolveDefault) || !legacyTester.authorize(resolveSelected) {
		t.Fatal("legacy ai should remain authorized during compatibility window")
	}
	if gatewayRoute.authorize(resolveDefault) || gatewayTester.authorize(resolveSelected) {
		t.Fatal("ai_gateway must NEVER be allowed to call legacy ResolveModel")
	}

	// 4. Full cutover revocation: once CORE_DISABLE_LEGACY_MODEL_RESOLVE=1 is active,
	// legacy "ai" clients cannot retrieve API keys either.
	revokedRoute := Principal{Service: ai, Scope: "route", legacyResolveDisabled: true}
	revokedTester := Principal{Service: ai, Scope: "model_test", Roles: []string{"admin"}, legacyResolveDisabled: true}
	if revokedRoute.authorize(resolveDefault) || revokedTester.authorize(resolveSelected) {
		t.Fatal("legacy ResolveModel must be denied for all clients once revoked")
	}
}

func TestM705G06ServiceKeyAndTokenVerification(t *testing.T) {
	env := map[string]string{
		"JWT_ED25519_SEED":                  strings.Repeat("11", 32),
		"CORE_BFF_KEY":                      strings.Repeat("22", 32),
		"CORE_AI_KEY":                       strings.Repeat("33", 32),
		"CORE_AI_GATEWAY_KEY":               strings.Repeat("44", 32),
		"CORE_DISABLE_LEGACY_MODEL_RESOLVE": "1",
	}
	cfg, err := LoadConfig(func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("LoadConfig failed: %v", err)
	}
	if !cfg.legacyResolveDisabled || !cfg.hasAIService() {
		t.Fatal("expected legacyResolveDisabled=true and hasAIService=true")
	}
	if !cfg.authenticatedService(aiGateway, env["CORE_AI_GATEWAY_KEY"]) {
		t.Fatal("ai_gateway key authentication failed")
	}
	if cfg.authenticatedService(aiGateway, env["CORE_AI_KEY"]) {
		t.Fatal("ai_gateway must not authenticate with legacy ai key")
	}

	// Valid AI delegation token works for ai_gateway; expired token and human token are rejected.
	validTok, err := cfg.issue("user-1", 1, ai, "route", time.Now().Add(time.Minute))
	if err != nil {
		t.Fatalf("issue valid delegation: %v", err)
	}
	if c, err := cfg.verify(validTok, aiGateway); err != nil || c.Scope != "route" {
		t.Fatalf("expected valid delegation for ai_gateway, got claims=%v err=%v", c, err)
	}
	expiredTok, err := cfg.issue("user-1", 1, ai, "route", time.Now().Add(-time.Second))
	if err != nil {
		t.Fatalf("issue expired delegation: %v", err)
	}
	if _, err := cfg.verify(expiredTok, aiGateway); err == nil {
		t.Fatal("expired delegation token must be rejected")
	}
	humanTok, err := cfg.issue("user-1", 1, bff, "human", time.Now().Add(time.Minute))
	if err != nil {
		t.Fatalf("issue human token: %v", err)
	}
	if _, err := cfg.verify(humanTok, aiGateway); err == nil {
		t.Fatal("human BFF token must be rejected by ai_gateway audience check")
	}

	// Duplicate CORE_AI_GATEWAY_KEY must be rejected.
	env["CORE_AI_GATEWAY_KEY"] = env["CORE_AI_KEY"]
	if _, err := LoadConfig(func(k string) string { return env[k] }); err == nil {
		t.Fatal("duplicate CORE_AI_GATEWAY_KEY must be rejected")
	}

	// R02: Full cutover with ONLY CORE_AI_GATEWAY_KEY (legacy CORE_AI_KEY removed) must succeed.
	fullCutoverEnv := map[string]string{
		"JWT_ED25519_SEED":                  strings.Repeat("11", 32),
		"CORE_BFF_KEY":                      strings.Repeat("22", 32),
		"CORE_AI_GATEWAY_KEY":               strings.Repeat("44", 32),
		"CORE_DISABLE_LEGACY_MODEL_RESOLVE": "1",
	}
	fullCfg, err := LoadConfig(func(k string) string { return fullCutoverEnv[k] })
	if err != nil {
		t.Fatalf("full cutover LoadConfig without CORE_AI_KEY failed: %v", err)
	}
	if !fullCfg.hasAIService() || !fullCfg.authenticatedService(aiGateway, fullCutoverEnv["CORE_AI_GATEWAY_KEY"]) {
		t.Fatal("expected full cutover config to authenticate ai_gateway")
	}
	if fullCfg.authenticatedService(ai, strings.Repeat("33", 32)) {
		t.Fatal("removed CORE_AI_KEY must not authenticate legacy ai service")
	}

	// R02 fail-fast: missing BOTH AI keys must fail startup.
	noAiEnv := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("11", 32),
		"CORE_BFF_KEY":     strings.Repeat("22", 32),
	}
	if _, err := LoadConfig(func(k string) string { return noAiEnv[k] }); err == nil {
		t.Fatal("LoadConfig must fail when neither CORE_AI_KEY nor CORE_AI_GATEWAY_KEY is set")
	}

	// R02 fail-fast: CORE_DISABLE_LEGACY_MODEL_RESOLVE=1 without CORE_AI_GATEWAY_KEY must fail startup.
	revokedNoGwEnv := map[string]string{
		"JWT_ED25519_SEED":                  strings.Repeat("11", 32),
		"CORE_BFF_KEY":                      strings.Repeat("22", 32),
		"CORE_AI_KEY":                       strings.Repeat("33", 32),
		"CORE_DISABLE_LEGACY_MODEL_RESOLVE": "1",
	}
	if _, err := LoadConfig(func(k string) string { return revokedNoGwEnv[k] }); err == nil {
		t.Fatal("LoadConfig must require CORE_AI_GATEWAY_KEY when CORE_DISABLE_LEGACY_MODEL_RESOLVE=1")
	}
}
