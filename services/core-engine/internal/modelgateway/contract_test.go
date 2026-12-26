package modelgateway

import (
	"context"
	"errors"
	"math"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestM705NoCredentialFieldsInModelGatewayContract(t *testing.T) {
	forbidden := []string{"api_key", "apikey", "secret", "password", "ciphertext", "authorization", "bearer", "access_token", "credential"}
	visited := map[protoreflect.FullName]bool{}

	var inspect func(md protoreflect.MessageDescriptor)
	inspect = func(md protoreflect.MessageDescriptor) {
		if visited[md.FullName()] {
			return
		}
		visited[md.FullName()] = true
		fields := md.Fields()
		for i := 0; i < fields.Len(); i++ {
			f := fields.Get(i)
			name := strings.ToLower(string(f.Name()))
			for _, bad := range forbidden {
				if strings.Contains(name, bad) {
					t.Fatalf("forbidden credential-like field %q found on %s", f.Name(), md.FullName())
				}
			}
			if f.Kind() == protoreflect.MessageKind || f.Kind() == protoreflect.GroupKind {
				inspect(f.Message())
			}
		}
	}

	roots := []protoreflect.MessageDescriptor{
		(&pb.CompleteRequest{}).ProtoReflect().Descriptor(),
		(&pb.CompleteResponse{}).ProtoReflect().Descriptor(),
		(&pb.StreamCompleteRequest{}).ProtoReflect().Descriptor(),
		(&pb.StreamCompleteResponse{}).ProtoReflect().Descriptor(),
		(&pb.ProbeModelRequest{}).ProtoReflect().Descriptor(),
		(&pb.ProbeModelResponse{}).ProtoReflect().Descriptor(),
	}
	for _, r := range roots {
		inspect(r)
	}
}

func TestM705RequestValidationAndErrorMapping(t *testing.T) {
	validMsg := []*pb.ModelMessage{{
		Role:    pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER,
		Content: "查看客户总数",
	}}
	validReq := &pb.CompleteRequest{
		TaskType:        pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:        validMsg,
		ResponseFormat:  pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_JSON_OBJECT,
		MaxOutputTokens: 512,
		Sampling:        &pb.ModelSamplingParams{Temperature: 0.2},
		Correlation:     &pb.ModelCorrelation{RequestId: "req-1", Stage: "route", AttemptBudgetRemaining: 2, DeadlineMs: 10000},
	}
	if err := ValidateCompleteRequest(validReq); err != nil {
		t.Fatalf("expected valid request, got %v", err)
	}

	badReqs := []*pb.CompleteRequest{
		nil,
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_UNSPECIFIED, Messages: validMsg},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE, Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_UNSPECIFIED, Content: "x"}}},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE, Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: ""}}},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE, Messages: validMsg, MaxOutputTokens: MaxOutputTokensLimit + 1},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE, Messages: validMsg, Sampling: &pb.ModelSamplingParams{Temperature: math.NaN()}},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE, Messages: validMsg, Sampling: &pb.ModelSamplingParams{Temperature: 2.5}},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE, Messages: validMsg, Correlation: &pb.ModelCorrelation{RequestId: "bad space!"}},
		{TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE, Messages: validMsg, Correlation: &pb.ModelCorrelation{AttemptBudgetRemaining: MaxAttemptBudget + 1}},
	}
	for i, r := range badReqs {
		if err := ValidateCompleteRequest(r); status.Code(err) != codes.InvalidArgument {
			t.Fatalf("case %d: expected InvalidArgument, got %v", i, err)
		}
	}

	if err := ValidateProbeModelRequest(&pb.ProbeModelRequest{ModelConfigId: "not-a-uuid"}); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("invalid probe uuid must fail with InvalidArgument, got %v", err)
	}
	if err := ValidateProbeModelRequest(&pb.ProbeModelRequest{ModelConfigId: "11111111-1111-4111-8111-111111111111"}); err != nil {
		t.Fatalf("valid probe request failed: %v", err)
	}

	// Verify frozen error mapping & retryability contract.
	if MapModelErrorToGRPC(pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED) != codes.ResourceExhausted {
		t.Fatal("rate limited must map to ResourceExhausted")
	}
	if MapModelErrorToGRPC(pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT) != codes.DeadlineExceeded {
		t.Fatal("timeout must map to DeadlineExceeded")
	}
	if MapModelErrorToGRPC(pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED) != codes.Canceled {
		t.Fatal("cancelled must map to Canceled")
	}
	if MapModelErrorToGRPC(pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_AUTH) != codes.PermissionDenied {
		t.Fatal("upstream auth must map to PermissionDenied")
	}
	if errObj := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_AUTH, 0, 401); errObj.Retryable {
		t.Fatal("upstream auth must not be retryable")
	}
	if errObj := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED, 1500, 429); !errObj.Retryable || errObj.RetryAfterMs != 1500 {
		t.Fatalf("unexpected rate limited public error: %+v", errObj)
	}
}

func TestM705UsageUnknownAndEffectiveDeadline(t *testing.T) {
	// Missing usage MUST be explicitly UNKNOWN, never billed as zero consumption.
	u := NormalizeUsage(nil)
	if u.Status != pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN || u.TotalTokens != 0 {
		t.Fatalf("expected UNKNOWN usage, got %+v", u)
	}
	uUnknownWithNoise := NormalizeUsage(&pb.ModelUsage{
		Status:       pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN,
		PromptTokens: 10,
	})
	if uUnknownWithNoise.PromptTokens != 0 || uUnknownWithNoise.Status != pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN {
		t.Fatalf("UNKNOWN usage must clear noisy token fields: %+v", uUnknownWithNoise)
	}

	now := time.Unix(1_700_000_000, 0)
	ctx, cancel := context.WithDeadline(context.Background(), now.Add(40*time.Second))
	defer cancel()
	dl, ok := EffectiveDeadline(ctx, now, now.Add(25*time.Second), 15_000, 30)
	if !ok || !dl.Equal(now.Add(15*time.Second)) {
		t.Fatalf("expected min deadline +15s, got %v ok=%v", dl.Sub(now), ok)
	}
	if _, ok := EffectiveDeadline(ctx, now, now.Add(-time.Second), 15_000, 30); ok {
		t.Fatal("expired delegation must return ok=false")
	}
}

type fakeExecutor struct {
	streamFn func(ctx context.Context, p gateway.Principal, req *pb.StreamCompleteRequest, sink *StreamSink) error
}

func (f fakeExecutor) Complete(_ context.Context, _ gateway.Principal, _ *pb.CompleteRequest) (*pb.CompleteResponse, error) {
	return &pb.CompleteResponse{
		Text:         "ok",
		FinishReason: pb.ModelFinishReason_MODEL_FINISH_REASON_STOP,
		Meta:         &pb.ModelExecutionMeta{ConfigId: "cfg-1", ConfigVersion: 3, ModelId: "stub-v1", Protocol: "chat_completions", AttemptsUsed: 1},
	}, nil
}

func (f fakeExecutor) StreamComplete(ctx context.Context, p gateway.Principal, req *pb.StreamCompleteRequest, sink *StreamSink) error {
	return f.streamFn(ctx, p, req, sink)
}

func (f fakeExecutor) ProbeModel(_ context.Context, _ gateway.Principal, req *pb.ProbeModelRequest) (*pb.ProbeModelResponse, error) {
	return &pb.ProbeModelResponse{
		Reachable: true,
		Meta:      &pb.ModelExecutionMeta{ConfigId: req.ModelConfigId, ConfigVersion: 2, ModelId: "stub-v1", Protocol: "chat_completions", AttemptsUsed: 1},
	}, nil
}

type captureStream struct {
	grpc.ServerStream
	ctx    context.Context
	events []*pb.StreamCompleteResponse
}

func (c *captureStream) Context() context.Context          { return c.ctx }
func (c *captureStream) SetHeader(metadata.MD) error       { return nil }
func (c *captureStream) SendHeader(metadata.MD) error      { return nil }
func (c *captureStream) SetTrailer(metadata.MD)            {}
func (c *captureStream) SendMsg(any) error                 { return nil }
func (c *captureStream) RecvMsg(any) error                 { return nil }
func (c *captureStream) Send(ev *pb.StreamCompleteResponse) error {
	c.events = append(c.events, ev)
	return nil
}

func TestM705ServerStreamInvariantsAndG06Enforcement(t *testing.T) {
	// 1. Disabled runtime returns Unimplemented only AFTER authorization & validation pass.
	disabledSrv := New(nil, nil)
	disabledSrv.principalLookup = func(context.Context) (gateway.Principal, bool) {
		return gateway.Principal{Service: "ai_gateway", Scope: "route"}, true
	}
	_, err := disabledSrv.Complete(context.Background(), &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_QUERY, // mismatched delegation scope!
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hi"}},
	})
	if status.Code(err) != codes.PermissionDenied {
		t.Fatalf("mismatched scope must fail with PermissionDenied even when runtime disabled, got %v", err)
	}
	_, err = disabledSrv.Complete(context.Background(), &pb.CompleteRequest{
		TaskType: pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages: []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "hi"}},
	})
	if status.Code(err) != codes.Unimplemented {
		t.Fatalf("valid authorized request on disabled runtime must return Unimplemented, got %v", err)
	}

	// 2. Streaming invariants: JSON_OBJECT drops text_delta; monotonic seq; single terminal event.
	srv := New(nil, fakeExecutor{
		streamFn: func(_ context.Context, _ gateway.Principal, _ *pb.StreamCompleteRequest, sink *StreamSink) error {
			if err := sink.EmitProgress("generating", "正在生成…"); err != nil {
				return err
			}
			if err := sink.EmitTextDelta("{\"intent\":\"query\"}"); err != nil {
				return err
			}
			if err := sink.EmitTerminal(&pb.ModelStreamTerminal{
				Status:       pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_DONE,
				Text:         "{\"intent\":\"query\"}",
				FinishReason: pb.ModelFinishReason_MODEL_FINISH_REASON_STOP,
				Meta:         &pb.ModelExecutionMeta{ConfigId: "cfg-1", ConfigVersion: 4, ModelId: "m1"},
			}); err != nil {
				return err
			}
			// Second terminal MUST fail.
			if err := sink.EmitTerminal(&pb.ModelStreamTerminal{
				Status: pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_DONE,
			}); err == nil {
				return errors.New("expected duplicate terminal to fail")
			}
			return nil
		},
	})
	srv.principalLookup = func(context.Context) (gateway.Principal, bool) {
		return gateway.Principal{Service: "ai_gateway", Scope: "route"}, true
	}

	// JSON_OBJECT stream must emit 0 text_delta even when emit_text_deltas=true.
	jsonStream := &captureStream{ctx: context.Background()}
	if err := srv.StreamComplete(&pb.StreamCompleteRequest{
		TaskType:       pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:       []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "查客户"}},
		ResponseFormat: pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_JSON_OBJECT,
		EmitTextDeltas: true,
	}, jsonStream); err != nil {
		t.Fatalf("StreamComplete JSON failed: %v", err)
	}
	if len(jsonStream.events) != 2 {
		t.Fatalf("expected 2 events (progress + terminal, 0 text_delta), got %d", len(jsonStream.events))
	}
	if jsonStream.events[0].Seq != 1 || jsonStream.events[1].Seq != 2 {
		t.Fatalf("non-monotonic seq: %d, %d", jsonStream.events[0].Seq, jsonStream.events[1].Seq)
	}
	if jsonStream.events[1].GetTerminal().GetUsage().GetStatus() != pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN {
		t.Fatal("missing usage in stream terminal must normalize to UNKNOWN")
	}

	// Plain-text stream with emit_text_deltas=true emits text_delta cleanly.
	textStream := &captureStream{ctx: context.Background()}
	if err := srv.StreamComplete(&pb.StreamCompleteRequest{
		TaskType:       pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		Messages:       []*pb.ModelMessage{{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "你好"}},
		ResponseFormat: pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_TEXT,
		EmitTextDeltas: true,
	}, textStream); err != nil {
		t.Fatalf("StreamComplete TEXT failed: %v", err)
	}
	if len(textStream.events) != 3 || textStream.events[1].GetTextDelta().GetDelta() == "" {
		t.Fatalf("expected progress + text_delta + terminal, got %d events", len(textStream.events))
	}
}
