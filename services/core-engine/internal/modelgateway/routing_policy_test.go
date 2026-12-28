package modelgateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/models"
)

type taskStubResolver struct {
	modelsByID map[string]models.ResolvedGatewayConfig
	poolOrder  []string
	counter    atomic.Int32
}

func (r *taskStubResolver) ResolveForGateway(_ context.Context, _ gateway.Principal, configID string) (models.ResolvedGatewayConfig, error) {
	return r.modelsByID[configID], nil
}

func (r *taskStubResolver) AuditProbeResult(_ context.Context, _ gateway.Principal, _ string, _ int32, _ bool) error {
	return nil
}

func (r *taskStubResolver) ResolveForGatewayForTask(
	_ context.Context,
	_ gateway.Principal,
	task pb.ModelTaskType,
	configID string,
	skipOpen func(string) bool,
) (models.ResolvedGatewayConfig, error) {
	if configID != "" {
		return r.modelsByID[configID], nil
	}
	if len(r.poolOrder) > 0 {
		var healthy []string
		for _, id := range r.poolOrder {
			if skipOpen == nil || !skipOpen(id) {
				healthy = append(healthy, id)
			}
		}
		candidates := healthy
		reason := "weighted_pool"
		if len(candidates) == 0 {
			candidates = r.poolOrder
			reason = "weighted_pool_all_open"
		} else if len(candidates) < len(r.poolOrder) {
			reason = "weighted_pool_steered"
		}
		idx := int(r.counter.Add(1)-1) % len(candidates)
		cfg := r.modelsByID[candidates[idx]]
		cfg.APIKey = append([]byte(nil), cfg.APIKey...)
		cfg.SelectionPolicy = "weighted_pool"
		cfg.SelectionReason = reason
		return cfg, nil
	}
	if task == pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE {
		cfg := r.modelsByID["light"]
		cfg.APIKey = append([]byte(nil), cfg.APIKey...)
		cfg.SelectionPolicy = "task_role"
		cfg.SelectionReason = "task_override:route"
		return cfg, nil
	}
	cfg := r.modelsByID["heavy"]
	cfg.APIKey = append([]byte(nil), cfg.APIKey...)
	cfg.SelectionPolicy = "task_role"
	cfg.SelectionReason = "task_default:generate"
	return cfg, nil
}

func TestM711TaskRoleRoutingAndWeightedPoolCircuitSteering(t *testing.T) {
	var lightHits, heavyHits atomic.Int32
	var lightFail atomic.Bool

	lightSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lightHits.Add(1)
		if lightFail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"message":"unavailable"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"light-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}`))
	}))
	defer lightSrv.Close()

	heavySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		heavyHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"heavy-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":40,"completion_tokens":20,"total_tokens":60}}`))
	}))
	defer heavySrv.Close()

	res := &taskStubResolver{
		modelsByID: map[string]models.ResolvedGatewayConfig{
			"light": {
				Model:           &pb.ModelConfig{Id: "light", ModelId: "fast-mini", BaseUrl: lightSrv.URL + "/v1", TimeoutSeconds: 5, MaxRetries: 0, Enabled: true, Version: 1},
				APIKey:          []byte("sk-light"),
				ExplicitAllowed: true,
			},
			"heavy": {
				Model:           &pb.ModelConfig{Id: "heavy", ModelId: "pro-flagship", BaseUrl: heavySrv.URL + "/v1", TimeoutSeconds: 5, MaxRetries: 0, Enabled: true, Version: 1},
				APIKey:          []byte("sk-heavy"),
				ExplicitAllowed: true,
			},
		},
	}

	govCfg := DefaultGovernorConfig()
	govCfg.CBFailureThreshold = 2
	govCfg.CBCooldown = 2 * time.Second
	gov := NewGovernor(govCfg)
	rt := NewRuntimeWithGovernor(res, NewTransportManager(), gov)
	defer rt.Close()

	p := gateway.Principal{WorkspaceID: "default", UserID: "u1", Scope: "route"}

	// 1. Task-role split: ROUTE -> light, GENERATE -> heavy.
	routeResp, err := rt.Complete(context.Background(), p, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hi"}},
	})
	if err != nil {
		t.Fatalf("route failed: %v", err)
	}
	if routeResp.Text != "light-ok" || routeResp.Meta.ModelId != "fast-mini" || routeResp.Meta.SelectionPolicy != "task_role" || routeResp.Meta.SelectionReason != "task_override:route" {
		t.Fatalf("unexpected route response: %+v", routeResp)
	}

	genResp, err := rt.Complete(context.Background(), p, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_GENERATE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "build table"}},
	})
	if err != nil {
		t.Fatalf("generate failed: %v", err)
	}
	if genResp.Text != "heavy-ok" || genResp.Meta.ModelId != "pro-flagship" || genResp.Meta.SelectionReason != "task_default:generate" {
		t.Fatalf("unexpected generate response: %+v", genResp)
	}

	// 2. Weighted pool with circuit-open pre-dispatch steering.
	res.poolOrder = []string{"light", "heavy"}
	lightFail.Store(true)
	// Trip light's circuit breaker (threshold=2).
	for i := 0; i < 4; i++ {
		_, _ = rt.Complete(context.Background(), p, &pb.CompleteRequest{
			TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_QUERY,
			Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "q"}},
		})
	}
	if !gov.IsCircuitOpen("light") {
		t.Fatal("expected light circuit to open after consecutive 503 failures")
	}

	beforeLight := lightHits.Load()
	steeredResp, err := rt.Complete(context.Background(), p, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_QUERY,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "q"}},
	})
	if err != nil {
		t.Fatalf("expected healthy pool member to succeed, got %v", err)
	}
	if steeredResp.Meta.ModelId != "pro-flagship" || steeredResp.Meta.SelectionReason != "weighted_pool_steered" {
		t.Fatalf("expected weighted_pool_steered to heavy, got %+v", steeredResp.Meta)
	}
	if lightHits.Load() != beforeLight {
		t.Fatal("open-circuit pool member must receive 0 requests while steered")
	}
}
