package modelgateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/models"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestM707G08RetriesBudgetAuthNoRetryAndMidStreamNoRetry(t *testing.T) {
	var transientCalls atomic.Int32
	var authCalls atomic.Int32
	var dropCalls atomic.Int32

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/flaky/chat/completions":
			n := transientCalls.Add(1)
			if n == 1 {
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":"rate_limited"}`))
				return
			}
			if n == 2 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"overload"}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{
					"finish_reason": "stop",
					"message":       map[string]any{"role": "assistant", "content": "recovered"},
				}},
				"usage": map[string]any{"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8},
			})

		case "/auth-fail/chat/completions":
			authCalls.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"invalid_api_key"}`))

		case "/drop-midstream/chat/completions":
			dropCalls.Add(1)
			// Emit first SSE chunk then abruptly sever the TCP connection before [DONE] / valid completion.
			hj, ok := w.(http.Hijacker)
			if !ok {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			conn, buf, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
			chunk := "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n"
			_, _ = buf.WriteString(httpHexLen(len(chunk)) + "\r\n" + chunk + "\r\n")
			_ = buf.Flush()
			_ = conn.Close() // Abrupt EOF without terminating chunk!
		}
	}))
	defer ts.Close()

	cfg := DefaultGovernorConfig()
	cfg.RetryBase = 15 * time.Millisecond
	cfg.RetryMax = 30 * time.Millisecond
	gov := NewGovernor(cfg)
	tm := NewTransportManager()
	defer tm.Close()

	resolver := &stubResolver{}
	rt := NewRuntimeWithGovernor(resolver, tm, gov)
	p := gateway.Principal{Service: "ai_gateway", Scope: "route", WorkspaceID: "default", UserID: "u-g08"}

	// 1. 429 -> 503 -> 200 succeeds on attempt 3 with 2 retries counted.
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: "cfg-flaky", BaseUrl: ts.URL + "/flaky", ModelId: "m1", TimeoutSeconds: 5, MaxRetries: 3, Version: 1},
		APIKey:          []byte("sk-g08"),
		ExplicitAllowed: true,
	}
	res, err := rt.Complete(context.Background(), p, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hi"}},
	})
	if err != nil || res.Text != "recovered" || res.Meta.AttemptsUsed != 3 || gov.Stats().RetriesPerformed != 2 {
		t.Fatalf("expected recovery on attempt 3, got res=%+v err=%v stats=%+v", res, err, gov.Stats())
	}

	// 2. Shared attempt budget cap: AttemptBudgetRemaining=2 stops strictly at 2 attempts even though MaxRetries=3.
	transientCalls.Store(0)
	_, err = rt.Complete(context.Background(), p, &pb.CompleteRequest{
		TaskType:    pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:    []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hi"}},
		Correlation: &pb.ModelCorrelation{RequestId: "req-cap", AttemptBudgetRemaining: 2},
	})
	if status.Code(err) != codes.Unavailable || transientCalls.Load() != 2 {
		t.Fatalf("expected budget cap at 2 attempts (503), got err=%v calls=%d", err, transientCalls.Load())
	}

	// 3. 401 auth failure must NOT retry even when MaxRetries=3.
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: "cfg-auth", BaseUrl: ts.URL + "/auth-fail", ModelId: "m1", TimeoutSeconds: 5, MaxRetries: 3, Version: 1},
		APIKey:          []byte("sk-bad"),
		ExplicitAllowed: true,
	}
	if _, err := rt.Complete(context.Background(), p, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hi"}},
	}); status.Code(err) != codes.PermissionDenied || authCalls.Load() != 1 {
		t.Fatalf("401 must fail immediately with 0 retries: err=%v calls=%d", err, authCalls.Load())
	}

	// 4. Mid-stream disconnect AFTER first text_delta MUST NOT retry (no duplicate partial output).
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: "cfg-drop", BaseUrl: ts.URL + "/drop-midstream", ModelId: "m1", TimeoutSeconds: 5, MaxRetries: 3, Version: 1},
		APIKey:          []byte("sk-drop"),
		ExplicitAllowed: true,
	}
	var streamed []string
	sink := NewStreamSink(func(ev *pb.StreamCompleteResponse) error {
		if d := ev.GetTextDelta(); d != nil {
			streamed = append(streamed, d.Delta)
		}
		return nil
	}, true)
	err = rt.StreamComplete(context.Background(), p, &pb.StreamCompleteRequest{
		TaskType:       pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:       []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "stream"}},
		ResponseFormat: pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_TEXT,
		EmitTextDeltas: true,
	}, sink)
	if err == nil || dropCalls.Load() != 1 || len(streamed) != 1 || streamed[0] != "partial" {
		t.Fatalf("mid-stream disconnect must not retry after partial delta: err=%v calls=%d streamed=%v", err, dropCalls.Load(), streamed)
	}
}

func httpHexLen(n int) string {
	const digits = "0123456789abcdef"
	if n == 0 {
		return "0"
	}
	var buf [8]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = digits[n&0xf]
		n >>= 4
	}
	return string(buf[i:])
}

func TestM707G09UserSaturationIsolationCancelRateCircuitAndDrain(t *testing.T) {
	var fakeNowMu sync.Mutex
	fakeNow := time.Unix(1_700_000_000, 0)
	nowFn := func() time.Time {
		fakeNowMu.Lock()
		defer fakeNowMu.Unlock()
		return fakeNow
	}
	advance := func(d time.Duration) {
		fakeNowMu.Lock()
		fakeNow = fakeNow.Add(d)
		fakeNowMu.Unlock()
	}

	releaseSlow := make(chan struct{})
	slowEntered := make(chan struct{}, 4)
	var failUpstream atomic.Bool
	var upstreamHits atomic.Int32

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		switch r.URL.Path {
		case "/slow/chat/completions":
			select {
			case slowEntered <- struct{}{}:
			default:
			}
			select {
			case <-releaseSlow:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": "ok"}}},
			})

		case "/fast/chat/completions":
			if failUpstream.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": "fast"}}},
				"usage":   map[string]any{"prompt_tokens": 30, "completion_tokens": 30, "total_tokens": 60},
			})
		}
	}))
	defer ts.Close()

	cfg := DefaultGovernorConfig()
	cfg.MaxInflightGlobal = 8
	cfg.MaxQueueGlobal = 8
	cfg.MaxInflightWorkspace = 8
	cfg.MaxQueueWorkspace = 8
	cfg.MaxInflightUser = 1
	cfg.MaxQueueUser = 1
	cfg.MaxInflightModel = 8
	cfg.MaxQueueModel = 8
	cfg.RPMUser = 100
	cfg.TPMUser = 100
	cfg.CBFailureThreshold = 2
	cfg.CBCooldown = 10 * time.Second
	cfg.RetryBase = 10 * time.Millisecond
	cfg.RetryMax = 20 * time.Millisecond
	cfg.Now = nowFn

	gov := NewGovernor(cfg)
	tm := NewTransportManager()
	defer tm.Close()
	resolver := &stubResolver{
		defaultCfg: &models.ResolvedGatewayConfig{
			Model:           &pb.ModelConfig{Id: "cfg-slow", BaseUrl: ts.URL + "/slow", ModelId: "m-slow", TimeoutSeconds: 10, MaxRetries: 0, Version: 1},
			APIKey:          []byte("sk-g09"),
			ExplicitAllowed: true,
		},
		byID: map[string]models.ResolvedGatewayConfig{
			"11111111-1111-4111-8111-111111111111": {
				Model:           &pb.ModelConfig{Id: "11111111-1111-4111-8111-111111111111", BaseUrl: ts.URL + "/fast", ModelId: "m-fast", TimeoutSeconds: 5, MaxRetries: 0, Version: 1},
				APIKey:          []byte("sk-probe"),
				ExplicitAllowed: true,
			},
		},
	}
	rt := NewRuntimeWithGovernor(resolver, tm, gov)

	userA := gateway.Principal{Service: "ai_gateway", Scope: "route", WorkspaceID: "default", UserID: "user-A"}
	userB := gateway.Principal{Service: "ai_gateway", Scope: "route", WorkspaceID: "default", UserID: "user-B"}
	probeAdmin := gateway.Principal{Service: "ai_gateway", Scope: "model_test", Roles: []string{"admin"}, WorkspaceID: "default", UserID: "user-A"}
	req := &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "work"}},
	}

	// 1. User A fills its inflight=1 slot and queue=1 slot.
	doneA1 := make(chan error, 1)
	go func() {
		_, err := rt.Complete(context.Background(), userA, req)
		doneA1 <- err
	}()
	<-slowEntered

	ctxA2, cancelA2 := context.WithCancel(context.Background())
	doneA2 := make(chan error, 1)
	go func() {
		_, err := rt.Complete(ctxA2, userA, req)
		doneA2 <- err
	}()
	// Wait until A2 enters the wait queue.
	deadlineWait := time.Now().Add(2 * time.Second)
	for gov.Stats().QueuedInteractive < 1 && time.Now().Before(deadlineWait) {
		time.Sleep(5 * time.Millisecond)
	}
	if gov.Stats().QueuedInteractive != 1 {
		t.Fatalf("expected A2 queued, stats=%+v", gov.Stats())
	}

	// User A's 3rd concurrent request MUST be immediately rejected with QUEUE_SATURATED (ResourceExhausted).
	if _, err := rt.Complete(context.Background(), userA, req); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("expected ResourceExhausted for saturated user A, got %v", err)
	}

	// Simultaneously, separate probe lane AND User B succeed without being blocked by User A!
	probeRes, err := rt.ProbeModel(context.Background(), probeAdmin, &pb.ProbeModelRequest{ModelConfigId: "11111111-1111-4111-8111-111111111111"})
	if err != nil || !probeRes.Reachable {
		t.Fatalf("probe lane must remain isolated from saturated interactive user: res=%+v err=%v", probeRes, err)
	}
	resolver.mu.Lock()
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: "cfg-fast", BaseUrl: ts.URL + "/fast", ModelId: "m-fast", TimeoutSeconds: 5, MaxRetries: 0, Version: 1},
		APIKey:          []byte("sk-fast"),
		ExplicitAllowed: true,
	}
	resolver.mu.Unlock()
	resB, err := rt.Complete(context.Background(), userB, req)
	if err != nil || resB.Text != "fast" {
		t.Fatalf("user B must succeed while user A is saturated: res=%+v err=%v", resB, err)
	}

	// Cancelling queued A2 releases queue slot immediately with Canceled.
	cancelA2()
	if err := <-doneA2; status.Code(err) != codes.Canceled {
		t.Fatalf("queued canceled request expected Canceled, got %v", err)
	}
	close(releaseSlow)
	if err := <-doneA1; err != nil {
		t.Fatalf("A1 should finish cleanly after release, got %v", err)
	}
	st := gov.Stats()
	// 60 known tokens from probeAdmin (/fast) + 60 known tokens from userB (/fast) + 1 unknown usage call from userA (/slow).
	if st.InflightGlobal != 0 || st.QueuedInteractive != 0 || st.UnknownUsageCalls != 1 || st.KnownTotalTokens != 120 {
		t.Fatalf("unexpected post-drain/usage stats (expect 0 inflight, 0 queued, 1 unknown, 120 known): %+v", st)
	}

	// 2. TPM quota enforcement & recovery after 60s sliding window.
	// userB already consumed 60 known tokens; TPMUser=100, next request estimates >40 tokens -> RATE_LIMITED!
	if _, err := rt.Complete(context.Background(), userB, req); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("expected TPM ResourceExhausted for userB, got %v", err)
	}
	advance(61 * time.Second)
	if _, err := rt.Complete(context.Background(), userB, req); err != nil {
		t.Fatalf("userB should recover after 60s TPM window expires, got %v", err)
	}

	// 3. Circuit breaker: 2 consecutive 503s trip circuit Open; 3rd fails fast with 0 HTTP hits; cooldown -> HalfOpen probe recovers.
	advance(61 * time.Second)
	failUpstream.Store(true)
	for i := 0; i < 2; i++ {
		if _, err := rt.Complete(context.Background(), userB, req); status.Code(err) != codes.Unavailable {
			t.Fatalf("failure %d expected Unavailable, got %v", i+1, err)
		}
	}
	hitsBeforeOpen := upstreamHits.Load()
	if _, err := rt.Complete(context.Background(), userB, req); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("open circuit expected FailedPrecondition, got %v", err)
	}
	if upstreamHits.Load() != hitsBeforeOpen {
		t.Fatalf("open circuit must not hit upstream (before=%d after=%d)", hitsBeforeOpen, upstreamHits.Load())
	}
	// Advance past cooldown and restore upstream -> HalfOpen probe succeeds & closes circuit.
	failUpstream.Store(false)
	advance(11 * time.Second)
	if res, err := rt.Complete(context.Background(), userB, req); err != nil || res.Text != "fast" {
		t.Fatalf("half-open probe expected recovery, got res=%+v err=%v", res, err)
	}
	if gov.Stats().CircuitRejected < 1 {
		t.Fatalf("expected CircuitRejected >= 1, got %+v", gov.Stats())
	}

	// 4. Graceful shutdown drain: rejects new requests while waiting for active in-flight calls.
	releaseDrain := make(chan struct{})
	drainEntered := make(chan struct{}, 1)
	slowDrainTS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		drainEntered <- struct{}{}
		<-releaseDrain
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": "drained"}}},
		})
	}))
	defer slowDrainTS.Close()

	advance(61 * time.Second)
	resolver.mu.Lock()
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: "cfg-drain", BaseUrl: slowDrainTS.URL + "/v1", ModelId: "m-d", TimeoutSeconds: 5, MaxRetries: 0, Version: 1},
		APIKey:          []byte("sk-drain"),
		ExplicitAllowed: true,
	}
	resolver.mu.Unlock()

	inflightDone := make(chan error, 1)
	go func() {
		_, err := rt.Complete(context.Background(), userA, req)
		inflightDone <- err
	}()
	<-drainEntered

	shutdownDone := make(chan error, 1)
	go func() {
		shutdownDone <- rt.Shutdown(context.Background())
	}()
	for !gov.Stats().Draining {
		time.Sleep(5 * time.Millisecond)
	}
	if _, err := rt.Complete(context.Background(), userB, req); status.Code(err) != codes.Unavailable {
		t.Fatalf("new requests during drain must be rejected with Unavailable, got %v", err)
	}
	close(releaseDrain)
	if err := <-inflightDone; err != nil {
		t.Fatalf("in-flight request should complete during drain, got %v", err)
	}
	if err := <-shutdownDone; err != nil {
		t.Fatalf("Shutdown should finish cleanly, got %v", err)
	}
	if gov.Stats().InflightGlobal != 0 {
		t.Fatalf("expected 0 inflight after Shutdown, got %+v", gov.Stats())
	}
}
