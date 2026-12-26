package modelgateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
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

type stubResolver struct {
	mu          sync.Mutex
	defaultCfg  *models.ResolvedGatewayConfig
	byID        map[string]models.ResolvedGatewayConfig
	resolveErr  error
	probeAudits []struct {
		id      string
		version int32
		success bool
	}
}

func (s *stubResolver) ResolveForGateway(_ context.Context, _ gateway.Principal, configID string) (models.ResolvedGatewayConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.resolveErr != nil {
		return models.ResolvedGatewayConfig{}, s.resolveErr
	}
	var src models.ResolvedGatewayConfig
	if configID == "" {
		if s.defaultCfg == nil {
			return models.ResolvedGatewayConfig{}, models.ErrNoDefaultModel
		}
		src = *s.defaultCfg
	} else {
		cfg, ok := s.byID[configID]
		if !ok {
			return models.ResolvedGatewayConfig{}, models.ErrModelNotFound
		}
		src = cfg
	}
	// Return a fresh key copy since Runtime clears resolved.APIKey on exit.
	keyCopy := append([]byte(nil), src.APIKey...)
	src.APIKey = keyCopy
	return src, nil
}

func (s *stubResolver) AuditProbeResult(_ context.Context, _ gateway.Principal, configID string, version int32, success bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.probeAudits = append(s.probeAudits, struct {
		id      string
		version int32
		success bool
	}{configID, version, success})
	return nil
}

func TestM706ProtocolDetectionOpenAIGeminiAndCustom(t *testing.T) {
	// OpenAI default uses max_completion_tokens first.
	spec, err := DetectProtocol("https://api.openai.com/v1", false)
	if err != nil || spec.Protocol != ProtocolChatCompletions || spec.EndpointURL != "https://api.openai.com/v1/chat/completions" || spec.PrimaryLimitKey != "max_completion_tokens" {
		t.Fatalf("OpenAI spec mismatch: %+v err=%v", spec, err)
	}
	// Gemini OpenAI-compatible endpoint uses max_tokens first.
	spec, err = DetectProtocol("https://generativelanguage.googleapis.com/v1beta/openai/", false)
	if err != nil || spec.Protocol != ProtocolChatCompletions || spec.EndpointURL != "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" || spec.PrimaryLimitKey != "max_tokens" {
		t.Fatalf("Gemini spec mismatch: %+v err=%v", spec, err)
	}
	// Direct /chat/completions endpoint does not double-append.
	spec, err = DetectProtocol("https://relay.example.com/custom/chat/completions", false)
	if err != nil || spec.Protocol != ProtocolChatCompletions || spec.EndpointURL != "https://relay.example.com/custom/chat/completions" {
		t.Fatalf("Direct chat spec mismatch: %+v err=%v", spec, err)
	}
	// Responses endpoint.
	spec, err = DetectProtocol("https://relay.example.com/v1/responses", false)
	if err != nil || spec.Protocol != ProtocolResponses || spec.EndpointURL != "https://relay.example.com/v1/responses" {
		t.Fatalf("Responses spec mismatch: %+v err=%v", spec, err)
	}
	// Forbidden private/metadata/http targets without explicit allowlist.
	for _, bad := range []string{
		"http://api.openai.com/v1",
		"https://127.0.0.1:8443/v1",
		"https://169.254.169.254/latest",
		"https://10.0.0.5/v1",
		"https://100.64.0.1/v1",
		"https://localhost/v1",
		"https://api.openai.com/v1?x=1",
	} {
		if _, err := DetectProtocol(bad, false); err == nil {
			t.Fatalf("expected %q to be blocked by outbound policy", bad)
		}
	}
	// Public IP policy checks.
	if isPublicAddr(netip.MustParseAddr("169.254.169.254"), true) ||
		isPublicAddr(netip.MustParseAddr("10.1.2.3"), true) ||
		isPublicAddr(netip.MustParseAddr("100.64.1.1"), true) ||
		isPublicAddr(netip.MustParseAddr("127.0.0.1"), true) {
		t.Fatal("private/metadata/CGNAT/loopback IPs must be rejected")
	}
	if !isPublicAddr(netip.MustParseAddr("1.1.1.1"), false) {
		t.Fatal("public IP must be allowed")
	}
	if isPublicAddr(netip.MustParseAddr("198.18.0.5"), false) || !isPublicAddr(netip.MustParseAddr("198.18.0.5"), true) {
		t.Fatal("RFC2544 TUN fake-IP must only be allowed for domain DNS resolution, never IP literals")
	}
}

func TestM706G03ConnectionReuseKeyRotationAndCookieIsolation(t *testing.T) {
	var mu sync.Mutex
	conns := map[string]int{}
	var seenAuth []string
	var seenCookies []string

	var ts *httptest.Server
	ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		conns[r.RemoteAddr]++
		seenAuth = append(seenAuth, r.Header.Get("Authorization"))
		seenCookies = append(seenCookies, r.Header.Get("Cookie"))
		mu.Unlock()

		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		http.SetCookie(w, &http.Cookie{Name: "tenant_session", Value: "should-never-echo"})
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"finish_reason": "stop",
				"message":       map[string]any{"role": "assistant", "content": fmt.Sprintf("reply:%v", body["model"])},
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
		})
	}))
	defer ts.Close()

	resolver := &stubResolver{
		defaultCfg: &models.ResolvedGatewayConfig{
			Model: &pb.ModelConfig{
				Id: "11111111-1111-4111-8111-111111111111", BaseUrl: ts.URL + "/v1", ModelId: "model-alpha",
				TimeoutSeconds: 10, MaxRetries: 0, Enabled: true, IsDefault: true, Version: 1,
			},
			APIKey:          []byte("sk-alpha-secret-0001"),
			ExplicitAllowed: true,
		},
	}
	tm := NewTransportManager()
	defer tm.Close()
	rt := NewRuntime(resolver, tm)
	p := gateway.Principal{Service: "ai_gateway", Scope: "route", WorkspaceID: "default"}
	req := &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hi"}},
	}

	resp1, err := rt.Complete(context.Background(), p, req)
	if err != nil || resp1.Text != "reply:model-alpha" || resp1.Meta.ConfigVersion != 1 || resp1.Usage.TotalTokens != 15 {
		t.Fatalf("call 1 failed: resp=%+v err=%v", resp1, err)
	}

	// Rotate default model & API key on the SAME origin.
	resolver.mu.Lock()
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model: &pb.ModelConfig{
			Id: "22222222-2222-4222-8222-222222222222", BaseUrl: ts.URL + "/v1", ModelId: "model-beta",
			TimeoutSeconds: 10, MaxRetries: 0, Enabled: true, IsDefault: true, Version: 2,
		},
		APIKey:          []byte("sk-beta-secret-0002"),
		ExplicitAllowed: true,
	}
	resolver.mu.Unlock()

	resp2, err := rt.Complete(context.Background(), p, req)
	if err != nil || resp2.Text != "reply:model-beta" || resp2.Meta.ConfigVersion != 2 || resp2.Meta.ModelId != "model-beta" {
		t.Fatalf("call 2 failed: resp=%+v err=%v", resp2, err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(conns) != 1 {
		t.Fatalf("expected 1 reused TCP connection across same-origin model/key rotation, got %d (%v)", len(conns), conns)
	}
	if len(seenAuth) != 2 || seenAuth[0] != "Bearer sk-alpha-secret-0001" || seenAuth[1] != "Bearer sk-beta-secret-0002" {
		t.Fatalf("unexpected Authorization headers: %v", seenAuth)
	}
	if seenCookies[0] != "" || seenCookies[1] != "" {
		t.Fatalf("Cookie leaked across requests: %v", seenCookies)
	}

	// Disable/clear default model -> next call immediately sees no default model.
	resolver.mu.Lock()
	resolver.defaultCfg = nil
	resolver.mu.Unlock()
	if _, err := rt.Complete(context.Background(), p, req); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("expected FailedPrecondition when default cleared, got %v", err)
	}
}

func TestM706G07ChatAndResponsesCompatEdgeCasesAndProbeModel(t *testing.T) {
	var chatCalls atomic.Int32
	var respCalls atomic.Int32
	var probeCalls atomic.Int32
	var redirectTargetHits atomic.Int32

	var ts *httptest.Server
	ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/chat-compat/chat/completions":
			n := chatCalls.Add(1)
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if n == 1 {
				// Reject max_tokens to trigger compat fallback to max_completion_tokens.
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"message":"Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens'."}}`))
				return
			}
			if _, ok := body["max_completion_tokens"]; !ok {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			// Include hidden reasoning_content that MUST NOT replace or pollute content.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{
					"finish_reason": "length",
					"message": map[string]any{
						"role":              "assistant",
						"reasoning_content": "INTERNAL_SECRET_THOUGHT",
						"content":           "truncated answer",
					},
				}},
			})

		case "/reasoning-only/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{
					"finish_reason": "stop",
					"message": map[string]any{
						"role":              "assistant",
						"reasoning_content": "ONLY_REASONING_MUST_NEVER_LEAK",
						"content":           "",
					},
				}},
			})

		case "/responses-compat/responses":
			n := respCalls.Add(1)
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if n == 1 {
				// Reject primary payload to verify minimal fallback (input as string, no instructions).
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"error":"unsupported instructions field"}`))
				return
			}
			if _, hasInstructions := body["instructions"]; hasInstructions {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "completed",
				"output": []any{
					map[string]any{"type": "reasoning", "content": []any{map[string]any{"type": "summary_text", "text": "HIDDEN_REASONING"}}},
					map[string]any{"type": "message", "content": []any{map[string]any{"type": "output_text", "text": "responses clean answer"}}},
				},
				"usage": map[string]any{"input_tokens": 12, "output_tokens": 8, "total_tokens": 20},
			})

		case "/responses-sse/responses":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			frames := []string{
				`data: {"type":"response.reasoning_text.delta","delta":"HIDDEN_THINK"}` + "\n\n",
				`data: {"type":"response.output_text.delta","delta":"第一段"}` + "\n\n",
				`data: {"type":"response.output_text.delta","delta":"第二段"}` + "\n\n",
				`data: {"type":"response.completed","response":{"status":"completed","output_text":"第一段第二段","usage":{"input_tokens":7,"output_tokens":6,"total_tokens":13}}}` + "\n\n",
				"data: [DONE]\n\n",
			}
			for _, f := range frames {
				_, _ = w.Write([]byte(f))
				if flusher != nil {
					flusher.Flush()
				}
			}

		case "/probe-fail/chat/completions":
			probeCalls.Add(1)
			w.Header().Set("Retry-After", "3")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":"upstream raw secret sk-should-never-echo"}`))

		case "/probe-ok/chat/completions":
			probeCalls.Add(1)
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			msgs, _ := body["messages"].([]any)
			if len(msgs) != 2 {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{
					"finish_reason": "stop",
					"message":       map[string]any{"role": "assistant", "content": "OK"},
				}},
			})

		case "/redirect/chat/completions":
			http.Redirect(w, r, ts.URL+"/redirect-target", http.StatusFound)

		case "/redirect-target":
			redirectTargetHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer ts.Close()

	cfgOKID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	cfgFailID := "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

	resolver := &stubResolver{
		byID: map[string]models.ResolvedGatewayConfig{
			cfgOKID: {
				Model:           &pb.ModelConfig{Id: cfgOKID, BaseUrl: ts.URL + "/probe-ok", ModelId: "m-ok", TimeoutSeconds: 5, MaxRetries: 3, Version: 4},
				APIKey:          []byte("sk-probe-ok"),
				ExplicitAllowed: true,
			},
			cfgFailID: {
				Model:           &pb.ModelConfig{Id: cfgFailID, BaseUrl: ts.URL + "/probe-fail", ModelId: "m-fail", TimeoutSeconds: 5, MaxRetries: 3, Version: 5},
				APIKey:          []byte("sk-probe-fail"),
				ExplicitAllowed: true,
			},
		},
	}
	tm := NewTransportManager()
	defer tm.Close()
	rt := NewRuntime(resolver, tm)
	routeP := gateway.Principal{Service: "ai_gateway", Scope: "route", WorkspaceID: "default"}
	probeP := gateway.Principal{Service: "ai_gateway", Scope: "model_test", Roles: []string{"admin"}, WorkspaceID: "default"}

	// 1. Chat Completions max_tokens -> max_completion_tokens compat fallback + truncation + unknown usage + no reasoning leak.
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: cfgOKID, BaseUrl: ts.URL + "/chat-compat", ModelId: "m-chat", TimeoutSeconds: 5, Version: 1},
		APIKey:          []byte("sk-chat"),
		ExplicitAllowed: true,
	}
	resChat, err := rt.Complete(context.Background(), routeP, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "test"}},
	})
	if err != nil {
		t.Fatalf("chat compat failed: %v", err)
	}
	if resChat.Text != "truncated answer" || strings.Contains(resChat.Text, "INTERNAL_SECRET_THOUGHT") ||
		resChat.FinishReason != pb.ModelFinishReason_MODEL_FINISH_REASON_LENGTH ||
		resChat.Meta.AttemptsUsed != 2 ||
		resChat.Usage.Status != pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN {
		t.Fatalf("unexpected chat compat result: %+v", resChat)
	}

	// 2. Reasoning-only empty content must fail with PROTOCOL_INVALID (never expose reasoning_content).
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: cfgOKID, BaseUrl: ts.URL + "/reasoning-only", ModelId: "m-r", TimeoutSeconds: 5, Version: 1},
		APIKey:          []byte("sk-r"),
		ExplicitAllowed: true,
	}
	if _, err := rt.Complete(context.Background(), routeP, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "test"}},
	}); status.Code(err) != codes.Unavailable || strings.Contains(err.Error(), "ONLY_REASONING") {
		t.Fatalf("reasoning-only response must fail cleanly without leaking reasoning, got %v", err)
	}

	// 3. Responses API primary -> minimal fallback, strips reasoning output item, preserves usage.
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: cfgOKID, BaseUrl: ts.URL + "/responses-compat/responses", ModelId: "m-resp", TimeoutSeconds: 5, Version: 2},
		APIKey:          []byte("sk-resp"),
		ExplicitAllowed: true,
	}
	resResp, err := rt.Complete(context.Background(), routeP, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{
			{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_SYSTEM, Content: "sys"},
			{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hello"},
		},
	})
	if err != nil {
		t.Fatalf("responses compat failed: %v", err)
	}
	if resResp.Text != "responses clean answer" || strings.Contains(resResp.Text, "HIDDEN_REASONING") ||
		resResp.Meta.Protocol != ProtocolResponses || resResp.Meta.AttemptsUsed != 2 ||
		resResp.Usage.Status != pb.ModelUsageStatus_MODEL_USAGE_STATUS_KNOWN || resResp.Usage.TotalTokens != 20 {
		t.Fatalf("unexpected responses result: %+v", resResp)
	}

	// 4. Responses SSE streaming: emits plain-text deltas (0 reasoning deltas) and respects JSON_OBJECT suppression.
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: cfgOKID, BaseUrl: ts.URL + "/responses-sse/responses", ModelId: "m-sse", TimeoutSeconds: 5, Version: 3},
		APIKey:          []byte("sk-sse"),
		ExplicitAllowed: true,
	}
	var textEvs []*pb.StreamCompleteResponse
	textSink := NewStreamSink(func(ev *pb.StreamCompleteResponse) error {
		textEvs = append(textEvs, ev)
		return nil
	}, true)
	if err := rt.StreamComplete(context.Background(), routeP, &pb.StreamCompleteRequest{
		TaskType:       pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:       []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "stream"}},
		ResponseFormat: pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_TEXT,
		EmitTextDeltas: true,
	}, textSink); err != nil {
		t.Fatalf("responses SSE stream failed: %v", err)
	}
	var gotDeltas []string
	var term *pb.ModelStreamTerminal
	for _, ev := range textEvs {
		if d := ev.GetTextDelta(); d != nil {
			gotDeltas = append(gotDeltas, d.Delta)
		}
		if tmEv := ev.GetTerminal(); tmEv != nil {
			term = tmEv
		}
	}
	if strings.Join(gotDeltas, "") != "第一段第二段" || term == nil || term.Text != "第一段第二段" || term.Usage.TotalTokens != 13 {
		t.Fatalf("unexpected responses SSE stream deltas=%v term=%+v", gotDeltas, term)
	}

	// JSON_OBJECT mode must emit 0 text_delta even over SSE.
	var jsonEvs []*pb.StreamCompleteResponse
	jsonSink := NewStreamSink(func(ev *pb.StreamCompleteResponse) error {
		jsonEvs = append(jsonEvs, ev)
		return nil
	}, false)
	if err := rt.StreamComplete(context.Background(), routeP, &pb.StreamCompleteRequest{
		TaskType:       pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:       []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "stream"}},
		ResponseFormat: pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_JSON_OBJECT,
		EmitTextDeltas: true,
	}, jsonSink); err != nil {
		t.Fatalf("responses JSON stream failed: %v", err)
	}
	for _, ev := range jsonEvs {
		if ev.GetTextDelta() != nil {
			t.Fatal("JSON_OBJECT stream must emit 0 text_delta")
		}
	}

	// 5. ProbeModel: fixed probe, strictly 1 attempt (0 retries even on 429), sanitized error, audited.
	probeCalls.Store(0)
	okProbe, err := rt.ProbeModel(context.Background(), probeP, &pb.ProbeModelRequest{ModelConfigId: cfgOKID})
	if err != nil || !okProbe.Reachable || okProbe.Meta.AttemptsUsed != 1 || probeCalls.Load() != 1 {
		t.Fatalf("ProbeModel ok failed: resp=%+v err=%v calls=%d", okProbe, err, probeCalls.Load())
	}
	probeCalls.Store(0)
	failProbe, err := rt.ProbeModel(context.Background(), probeP, &pb.ProbeModelRequest{ModelConfigId: cfgFailID})
	if err != nil || failProbe.Reachable || failProbe.Meta.AttemptsUsed != 1 || probeCalls.Load() != 1 {
		t.Fatalf("ProbeModel fail must not retry: resp=%+v err=%v calls=%d", failProbe, err, probeCalls.Load())
	}
	if failProbe.Error.Code != pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED ||
		failProbe.Error.RetryAfterMs != 3000 ||
		strings.Contains(failProbe.Error.Message, "sk-should-never-echo") {
		t.Fatalf("ProbeModel error sanitization failed: %+v", failProbe.Error)
	}
	if len(resolver.probeAudits) != 2 || !resolver.probeAudits[0].success || resolver.probeAudits[1].success {
		t.Fatalf("expected 2 probe audits (true, false), got %+v", resolver.probeAudits)
	}

	// 6. Redirect blocking: 302 MUST NOT follow redirect target.
	resolver.defaultCfg = &models.ResolvedGatewayConfig{
		Model:           &pb.ModelConfig{Id: cfgOKID, BaseUrl: ts.URL + "/redirect", ModelId: "m-redir", TimeoutSeconds: 5, Version: 1},
		APIKey:          []byte("sk-redir"),
		ExplicitAllowed: true,
	}
	if _, err := rt.Complete(context.Background(), routeP, &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "test"}},
	}); status.Code(err) != codes.FailedPrecondition || redirectTargetHits.Load() != 0 {
		t.Fatalf("redirect must be blocked without hitting target: err=%v hits=%d", err, redirectTargetHits.Load())
	}
}

func TestM706StreamingCancelAbortsUpstream(t *testing.T) {
	upstreamAborted := make(chan struct{})
	firstSent := make(chan struct{})

	var ts *httptest.Server
	ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = w.Write([]byte(`data: {"choices":[{"delta":{"content":"首块"}}]}` + "\n\n"))
		if flusher != nil {
			flusher.Flush()
		}
		close(firstSent)
		<-r.Context().Done()
		close(upstreamAborted)
	}))
	defer ts.Close()

	resolver := &stubResolver{
		defaultCfg: &models.ResolvedGatewayConfig{
			Model:           &pb.ModelConfig{Id: "33333333-3333-4333-8333-333333333333", BaseUrl: ts.URL + "/v1", ModelId: "m-slow", TimeoutSeconds: 10, Version: 1},
			APIKey:          []byte("sk-slow"),
			ExplicitAllowed: true,
		},
	}
	tm := NewTransportManager()
	defer tm.Close()
	rt := NewRuntime(resolver, tm)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var deltas []string
	sink := NewStreamSink(func(ev *pb.StreamCompleteResponse) error {
		if d := ev.GetTextDelta(); d != nil {
			deltas = append(deltas, d.Delta)
			cancel() // Cancel immediately after receiving first chunk!
		}
		return nil
	}, true)

	err := rt.StreamComplete(ctx, gateway.Principal{Service: "ai_gateway", Scope: "route", WorkspaceID: "default"}, &pb.StreamCompleteRequest{
		TaskType:       pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:       []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "slow"}},
		ResponseFormat: pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_TEXT,
		EmitTextDeltas: true,
	}, sink)

	if status.Code(err) != codes.Canceled {
		t.Fatalf("expected Canceled after mid-stream cancel, got %v", err)
	}
	if len(deltas) != 1 || deltas[0] != "首块" {
		t.Fatalf("expected first chunk before cancel, got %v", deltas)
	}
	select {
	case <-upstreamAborted:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream HTTP request was not aborted after StreamComplete cancellation")
	}
}
