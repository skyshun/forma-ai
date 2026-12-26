// Package modelgateway implements the internal Go model inference contract
// (ModelGatewayService), strictly separated from internal/gateway auth.
package modelgateway

import (
	"context"
	"math"
	"regexp"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	// Frozen M7-05 contract bounds.
	MaxMessages          = 64
	MaxMessageBytes      = 128 * 1024
	MaxTotalInputBytes   = 256 * 1024
	MaxOutputTokensLimit = 16384
	MaxAttemptBudget     = 6
	MaxCorrelationIDLen  = 128
	MaxDeadline          = 180 * time.Second

	// FixedProbeText is the only prompt ever sent by ProbeModel (model_test).
	// Business payloads are strictly prohibited on connectivity probes.
	FixedProbeText = "Reply with OK."
)

var (
	uuidPattern    = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
	safeTokenRegex = regexp.MustCompile("^[A-Za-z0-9_.:-]{1,128}$")

	errDenied        = status.Error(codes.PermissionDenied, "permission denied")
	errInvalidReq    = status.Error(codes.InvalidArgument, "invalid model gateway request")
	errExpired       = status.Error(codes.DeadlineExceeded, "request deadline exceeded")
	errNotEnabled    = status.Error(codes.Unimplemented, "model gateway runtime not enabled")
	errAuthRefresh   = status.Error(codes.Unavailable, "identity service unavailable")
	errInvalidConfig = status.Error(codes.InvalidArgument, "invalid model_config_id")
)

// ValidateCompleteRequest enforces frozen M7-05 bounds on CompleteRequest.
func ValidateCompleteRequest(req *pb.CompleteRequest) error {
	if req == nil {
		return errInvalidReq
	}
	return validateInferenceParams(
		req.TaskType,
		req.Messages,
		req.ResponseFormat,
		req.MaxOutputTokens,
		req.Sampling,
		req.Correlation,
	)
}

// ValidateStreamCompleteRequest enforces frozen M7-05 bounds on StreamCompleteRequest.
func ValidateStreamCompleteRequest(req *pb.StreamCompleteRequest) error {
	if req == nil {
		return errInvalidReq
	}
	return validateInferenceParams(
		req.TaskType,
		req.Messages,
		req.ResponseFormat,
		req.MaxOutputTokens,
		req.Sampling,
		req.Correlation,
	)
}

// ValidateProbeModelRequest enforces frozen M7-05 bounds on ProbeModelRequest.
func ValidateProbeModelRequest(req *pb.ProbeModelRequest) error {
	if req == nil || !uuidPattern.MatchString(req.ModelConfigId) {
		return errInvalidConfig
	}
	return validateCorrelation(req.Correlation)
}

func validateInferenceParams(
	task pb.ModelTaskType,
	messages []*pb.ModelMessage,
	format pb.ModelResponseFormat,
	maxOutputTokens int32,
	sampling *pb.ModelSamplingParams,
	corr *pb.ModelCorrelation,
) error {
	switch task {
	case pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE,
		pb.ModelTaskType_MODEL_TASK_TYPE_QUERY,
		pb.ModelTaskType_MODEL_TASK_TYPE_GENERATE,
		pb.ModelTaskType_MODEL_TASK_TYPE_REPAIR:
	default:
		return status.Error(codes.InvalidArgument, "unsupported task_type")
	}
	if len(messages) == 0 || len(messages) > MaxMessages {
		return status.Error(codes.InvalidArgument, "messages must contain 1..64 items")
	}
	totalBytes := 0
	for _, msg := range messages {
		if msg == nil {
			return status.Error(codes.InvalidArgument, "message cannot be nil")
		}
		switch msg.Role {
		case pb.ModelMessageRole_MODEL_MESSAGE_ROLE_SYSTEM,
			pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER,
			pb.ModelMessageRole_MODEL_MESSAGE_ROLE_ASSISTANT:
		default:
			return status.Error(codes.InvalidArgument, "invalid message role")
		}
		n := len(msg.Content)
		if n == 0 || n > MaxMessageBytes {
			return status.Error(codes.InvalidArgument, "message content size out of bounds")
		}
		totalBytes += n
		if totalBytes > MaxTotalInputBytes {
			return status.Error(codes.InvalidArgument, "total message content exceeds 256 KiB")
		}
	}
	switch format {
	case pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_UNSPECIFIED,
		pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_TEXT,
		pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_JSON_OBJECT:
	default:
		return status.Error(codes.InvalidArgument, "invalid response_format")
	}
	if maxOutputTokens < 0 || maxOutputTokens > MaxOutputTokensLimit {
		return status.Error(codes.InvalidArgument, "max_output_tokens out of bounds")
	}
	if sampling != nil {
		if math.IsNaN(sampling.Temperature) || math.IsInf(sampling.Temperature, 0) || sampling.Temperature < 0 || sampling.Temperature > 2 {
			return status.Error(codes.InvalidArgument, "temperature must be between 0 and 2")
		}
	}
	return validateCorrelation(corr)
}

func validateCorrelation(corr *pb.ModelCorrelation) error {
	if corr == nil {
		return nil
	}
	for _, field := range []string{corr.RequestId, corr.TurnKey, corr.SessionId, corr.Stage} {
		if field == "" {
			continue
		}
		if len(field) > MaxCorrelationIDLen || !safeTokenRegex.MatchString(field) {
			return status.Error(codes.InvalidArgument, "invalid correlation identifier")
		}
	}
	if corr.AttemptBudgetRemaining < 0 || corr.AttemptBudgetRemaining > MaxAttemptBudget {
		return status.Error(codes.InvalidArgument, "attempt_budget_remaining out of bounds")
	}
	if corr.DeadlineMs < 0 || int64(corr.DeadlineMs) > MaxDeadline.Milliseconds() {
		return status.Error(codes.InvalidArgument, "deadline_ms out of bounds")
	}
	return nil
}

// EffectiveDeadline computes the strict minimum deadline across gRPC context,
// delegation expiry, caller turn budget, model config timeout, and MaxDeadline.
func EffectiveDeadline(
	ctx context.Context,
	now time.Time,
	delegationExpiry time.Time,
	reqDeadlineMs int32,
	modelTimeoutSeconds int32,
) (time.Time, bool) {
	deadline := now.Add(MaxDeadline)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	if !delegationExpiry.IsZero() && delegationExpiry.Before(deadline) {
		deadline = delegationExpiry
	}
	if reqDeadlineMs > 0 {
		candidate := now.Add(time.Duration(reqDeadlineMs) * time.Millisecond)
		if candidate.Before(deadline) {
			deadline = candidate
		}
	}
	if modelTimeoutSeconds > 0 {
		candidate := now.Add(time.Duration(modelTimeoutSeconds) * time.Second)
		if candidate.Before(deadline) {
			deadline = candidate
		}
	}
	if !deadline.After(now) {
		return deadline, false
	}
	return deadline, true
}

// NormalizeUsage guarantees that missing provider usage is explicitly marked
// MODEL_USAGE_STATUS_UNKNOWN and never billed as zero consumption.
func NormalizeUsage(u *pb.ModelUsage) *pb.ModelUsage {
	if u == nil || u.Status == pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNSPECIFIED {
		return &pb.ModelUsage{Status: pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN}
	}
	out := &pb.ModelUsage{
		Status:           u.Status,
		PromptTokens:     max(u.PromptTokens, 0),
		CompletionTokens: max(u.CompletionTokens, 0),
		TotalTokens:      max(u.TotalTokens, 0),
	}
	if out.Status == pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN {
		out.PromptTokens = 0
		out.CompletionTokens = 0
		out.TotalTokens = 0
	}
	return out
}

// MapModelErrorToGRPC returns the canonical gRPC status code for each frozen ModelErrorCode.
func MapModelErrorToGRPC(code pb.ModelErrorCode) codes.Code {
	switch code {
	case pb.ModelErrorCode_MODEL_ERROR_CODE_NO_DEFAULT_MODEL,
		pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID,
		pb.ModelErrorCode_MODEL_ERROR_CODE_ENDPOINT_FORBIDDEN,
		pb.ModelErrorCode_MODEL_ERROR_CODE_CIRCUIT_OPEN,
		pb.ModelErrorCode_MODEL_ERROR_CODE_BUDGET_EXHAUSTED:
		return codes.FailedPrecondition
	case pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_AUTH,
		pb.ModelErrorCode_MODEL_ERROR_CODE_PERMISSION_DENIED:
		return codes.PermissionDenied
	case pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED,
		pb.ModelErrorCode_MODEL_ERROR_CODE_QUEUE_SATURATED:
		return codes.ResourceExhausted
	case pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT:
		return codes.DeadlineExceeded
	case pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED:
		return codes.Canceled
	case pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE,
		pb.ModelErrorCode_MODEL_ERROR_CODE_PROTOCOL_INVALID:
		return codes.Unavailable
	default:
		return codes.Internal
	}
}

// PublicError constructs a safe, sanitized ModelError with canonical retryability
// and zero raw provider payloads, URLs, or credentials.
func PublicError(code pb.ModelErrorCode, retryAfterMs, upstreamStatus int32) *pb.ModelError {
	msg := "model request failed"
	retryable := false
	switch code {
	case pb.ModelErrorCode_MODEL_ERROR_CODE_NO_DEFAULT_MODEL:
		msg = "no default model configured"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID:
		msg = "model configuration invalid"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_ENDPOINT_FORBIDDEN:
		msg = "model endpoint forbidden by outbound policy"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_AUTH:
		msg = "model provider authentication failed"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED:
		msg = "model rate limit exceeded"
		retryable = true
	case pb.ModelErrorCode_MODEL_ERROR_CODE_QUEUE_SATURATED:
		msg = "model gateway queue saturated"
		retryable = true
	case pb.ModelErrorCode_MODEL_ERROR_CODE_CIRCUIT_OPEN:
		msg = "model provider circuit breaker open"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT:
		msg = "model request timed out"
		retryable = true
	case pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE:
		msg = "model provider temporarily unavailable"
		retryable = true
	case pb.ModelErrorCode_MODEL_ERROR_CODE_PROTOCOL_INVALID:
		msg = "model provider returned an invalid response"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED:
		msg = "model request cancelled"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_BUDGET_EXHAUSTED:
		msg = "model attempt budget exhausted"
	case pb.ModelErrorCode_MODEL_ERROR_CODE_PERMISSION_DENIED:
		msg = "permission denied"
	}
	if retryAfterMs < 0 {
		retryAfterMs = 0
	}
	if upstreamStatus < 0 || upstreamStatus > 599 {
		upstreamStatus = 0
	}
	return &pb.ModelError{
		Code:               code,
		Message:            msg,
		Retryable:          retryable,
		RetryAfterMs:       retryAfterMs,
		UpstreamHttpStatus: upstreamStatus,
	}
}

// AllowStreamTextDeltas returns true only when the caller explicitly opted in
// AND the requested output is plain text (never structured JSON).
func AllowStreamTextDeltas(req *pb.StreamCompleteRequest) bool {
	if req == nil || !req.EmitTextDeltas {
		return false
	}
	return req.ResponseFormat != pb.ModelResponseFormat_MODEL_RESPONSE_FORMAT_JSON_OBJECT
}

// TaskTypeLabel returns a sanitized lowercase label for telemetry.
func TaskTypeLabel(task pb.ModelTaskType) string {
	name := strings.TrimPrefix(task.String(), "MODEL_TASK_TYPE_")
	return strings.ToLower(name)
}
