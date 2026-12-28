package modelgateway

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/models"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// ConfigResolver resolves and decrypts workspace model configurations inside Go Core.
type ConfigResolver interface {
	ResolveForGateway(ctx context.Context, p gateway.Principal, configID string) (models.ResolvedGatewayConfig, error)
	AuditProbeResult(ctx context.Context, p gateway.Principal, configID string, version int32, success bool) error
}

// TaskConfigResolver extends ConfigResolver with M7-11 workspace multi-model routing policy support.
type TaskConfigResolver interface {
	ConfigResolver
	ResolveForGatewayForTask(
		ctx context.Context,
		p gateway.Principal,
		task pb.ModelTaskType,
		configID string,
		skipOpen func(string) bool,
	) (models.ResolvedGatewayConfig, error)
}

// Runtime executes outbound Chat Completions and Responses requests over shared
// keep-alive HTTP transports with bounded concurrency, RPM/TPM quotas, circuit
// breaking, safe network retries, and graceful drain.
type Runtime struct {
	resolver  ConfigResolver
	transport *TransportManager
	governor  *Governor
}

// NewRuntime constructs an outbound Executor backed by the workspace model resolver,
// shared TransportManager, and default single-instance Governor.
func NewRuntime(resolver ConfigResolver, transport *TransportManager) *Runtime {
	return NewRuntimeWithGovernor(resolver, transport, NewGovernor(DefaultGovernorConfig()))
}

// NewRuntimeWithGovernor constructs a Runtime with an explicit Governor.
func NewRuntimeWithGovernor(resolver ConfigResolver, transport *TransportManager, gov *Governor) *Runtime {
	if transport == nil {
		transport = NewTransportManager()
	}
	if gov == nil {
		gov = NewGovernor(DefaultGovernorConfig())
	}
	return &Runtime{
		resolver:  resolver,
		transport: transport,
		governor:  gov,
	}
}

// Governor returns the runtime's concurrency/rate/circuit governor.
func (r *Runtime) Governor() *Governor {
	if r == nil {
		return nil
	}
	return r.governor
}

// Shutdown stops admitting new work, drains in-flight requests within ctx,
// and closes idle outbound connections.
func (r *Runtime) Shutdown(ctx context.Context) error {
	if r == nil {
		return nil
	}
	var err error
	if r.governor != nil {
		err = r.governor.Shutdown(ctx)
	}
	if r.transport != nil {
		r.transport.Close()
	}
	return err
}

// Close releases idle outbound connections immediately.
func (r *Runtime) Close() {
	if r != nil && r.transport != nil {
		r.transport.Close()
	}
}

type execOptions struct {
	configID        string
	taskType        pb.ModelTaskType
	taskLabel       string
	messages        []*pb.ModelMessage
	maxOutputTokens int32
	sampling        *pb.ModelSamplingParams
	correlation     *pb.ModelCorrelation
	stream          bool
	allowCompat     bool
	isProbe         bool
	onDelta         func(string) error
}

type execOutcome struct {
	text         string
	finishReason pb.ModelFinishReason
	usage        *pb.ModelUsage
	meta         *pb.ModelExecutionMeta
	modelErr     *pb.ModelError
	grpcErr      error
}

func (r *Runtime) Complete(ctx context.Context, p gateway.Principal, req *pb.CompleteRequest) (*pb.CompleteResponse, error) {
	out := r.execute(ctx, p, execOptions{
		taskType:        req.TaskType,
		taskLabel:       TaskTypeLabel(req.TaskType),
		messages:        req.Messages,
		maxOutputTokens: req.MaxOutputTokens,
		sampling:        req.Sampling,
		correlation:     req.Correlation,
		stream:          false,
		allowCompat:     true,
	})
	if out.grpcErr != nil {
		return nil, out.grpcErr
	}
	return &pb.CompleteResponse{
		Text:         out.text,
		FinishReason: out.finishReason,
		Usage:        NormalizeUsage(out.usage),
		Meta:         out.meta,
		Error:        out.modelErr,
	}, nil
}

func (r *Runtime) StreamComplete(ctx context.Context, p gateway.Principal, req *pb.StreamCompleteRequest, sink *StreamSink) error {
	_ = sink.EmitProgress("connecting", "正在连接模型服务…")
	allowDelta := AllowStreamTextDeltas(req)
	out := r.execute(ctx, p, execOptions{
		taskType:        req.TaskType,
		taskLabel:       TaskTypeLabel(req.TaskType),
		messages:        req.Messages,
		maxOutputTokens: req.MaxOutputTokens,
		sampling:        req.Sampling,
		correlation:     req.Correlation,
		stream:          true,
		allowCompat:     true,
		onDelta: func(delta string) error {
			if !allowDelta {
				return nil
			}
			return sink.EmitTextDelta(delta)
		},
	})
	if out.grpcErr != nil {
		if ctx.Err() == nil && !sink.Terminated() {
			termStatus := pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_ERROR
			finish := pb.ModelFinishReason_MODEL_FINISH_REASON_ERROR
			if out.modelErr != nil && out.modelErr.Code == pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED {
				termStatus = pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_CANCELLED
				finish = pb.ModelFinishReason_MODEL_FINISH_REASON_CANCELLED
			}
			_ = sink.EmitTerminal(&pb.ModelStreamTerminal{
				Status:       termStatus,
				FinishReason: finish,
				Usage:        NormalizeUsage(out.usage),
				Meta:         out.meta,
				Error:        out.modelErr,
			})
		}
		return out.grpcErr
	}
	return sink.EmitTerminal(&pb.ModelStreamTerminal{
		Status:       pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_DONE,
		Text:         out.text,
		FinishReason: out.finishReason,
		Usage:        NormalizeUsage(out.usage),
		Meta:         out.meta,
	})
}

func (r *Runtime) ProbeModel(ctx context.Context, p gateway.Principal, req *pb.ProbeModelRequest) (*pb.ProbeModelResponse, error) {
	// G07: Fixed probe text, no business data, strictly 1 attempt (0 retries), never mutates default.
	probeMsgs := []*pb.ModelMessage{
		{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_SYSTEM, Content: "Respond with OK only."},
		{Role: pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER, Content: "ping"},
	}
	out := r.execute(ctx, p, execOptions{
		configID:        req.ModelConfigId,
		taskLabel:       "model_test",
		messages:        probeMsgs,
		maxOutputTokens: probeOutputTokens,
		correlation:     req.Correlation,
		stream:          false,
		allowCompat:     false, // ProbeModel strictly performs 1 attempt and never retries.
		isProbe:         true,
	})

	success := out.grpcErr == nil
	if out.meta != nil && out.meta.ConfigId != "" && out.meta.ConfigVersion >= 1 {
		_ = r.resolver.AuditProbeResult(ctx, p, out.meta.ConfigId, out.meta.ConfigVersion, success)
	}
	if out.grpcErr != nil {
		if out.modelErr != nil && (out.modelErr.Code == pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_AUTH ||
			out.modelErr.Code == pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED ||
			out.modelErr.Code == pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT ||
			out.modelErr.Code == pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE ||
			out.modelErr.Code == pb.ModelErrorCode_MODEL_ERROR_CODE_PROTOCOL_INVALID) {
			return &pb.ProbeModelResponse{
				Reachable: false,
				Meta:      out.meta,
				Usage:     NormalizeUsage(out.usage),
				Error:     out.modelErr,
			}, nil
		}
		return nil, out.grpcErr
	}
	return &pb.ProbeModelResponse{
		Reachable: true,
		Meta:      out.meta,
		Usage:     NormalizeUsage(out.usage),
	}, nil
}

func (r *Runtime) execute(ctx context.Context, p gateway.Principal, opts execOptions) execOutcome {
	totalStarted := time.Now()
	if r.resolver == nil {
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID, 0, 0)
		return execOutcome{modelErr: me, grpcErr: status.Error(codes.Unavailable, me.Message)}
	}

	var (
		resolved models.ResolvedGatewayConfig
		err      error
	)
	if taskResolver, ok := r.resolver.(TaskConfigResolver); ok {
		var skipOpen func(string) bool
		if r.governor != nil {
			skipOpen = r.governor.IsCircuitOpen
		}
		resolved, err = taskResolver.ResolveForGatewayForTask(ctx, p, opts.taskType, opts.configID, skipOpen)
	} else {
		resolved, err = r.resolver.ResolveForGateway(ctx, p, opts.configID)
	}
	if err != nil {
		return mapResolveError(err)
	}
	defer clear(resolved.APIKey)

	if resolved.Model == nil || len(resolved.APIKey) == 0 {
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID, 0, 0)
		return execOutcome{modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
	}

	spec, err := DetectProtocol(resolved.Model.BaseUrl, resolved.ExplicitAllowed)
	if err != nil {
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_ENDPOINT_FORBIDDEN, 0, 0)
		return execOutcome{
			meta: &pb.ModelExecutionMeta{
				ConfigId:        resolved.Model.Id,
				ConfigVersion:   resolved.Model.Version,
				ModelId:         resolved.Model.ModelId,
				SelectionPolicy: resolved.SelectionPolicy,
				SelectionReason: resolved.SelectionReason,
			},
			modelErr: me,
			grpcErr:  status.Error(MapModelErrorToGRPC(me.Code), me.Message),
		}
	}

	meta := &pb.ModelExecutionMeta{
		ConfigId:        resolved.Model.Id,
		ConfigVersion:   resolved.Model.Version,
		ModelId:         resolved.Model.ModelId,
		Protocol:        spec.Protocol,
		SelectionPolicy: resolved.SelectionPolicy,
		SelectionReason: resolved.SelectionReason,
	}

	reqDeadlineMs := opts.correlation.GetDeadlineMs()
	deadline, ok := EffectiveDeadline(ctx, time.Now(), p.Expires(), reqDeadlineMs, resolved.Model.TimeoutSeconds)
	if !ok {
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT, 0, 0)
		meta.TotalMs = roundMs(time.Since(totalStarted))
		return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(codes.DeadlineExceeded, me.Message)}
	}
	callCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()

	lane := LaneInteractive
	if opts.isProbe {
		lane = LaneProbe
	}
	acqKey := AcquireKey{
		Lane:      lane,
		Workspace: p.WorkspaceID,
		User:      p.UserID,
		Model:     resolved.Model.Id,
	}

	// 1. Circuit breaker gate (interactive traffic only; manual admin ProbeModel bypasses open circuit).
	finishCircuit := func(bool, bool) {}
	if r.governor != nil && !opts.isProbe {
		var cbErr pb.ModelErrorCode
		finishCircuit, cbErr = r.governor.AllowCircuit(resolved.Model.Id)
		if cbErr != pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED {
			me := PublicError(cbErr, 0, 0)
			meta.TotalMs = roundMs(time.Since(totalStarted))
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
		}
	}
	circuitSuccess := false
	circuitUpstreamFault := false
	defer func() {
		finishCircuit(circuitSuccess, circuitUpstreamFault)
	}()

	// 2. RPM / TPM sliding-window quota gate (single-instance).
	if r.governor != nil && !opts.isProbe {
		est := estimateRequestTokens(opts.messages, opts.maxOutputTokens)
		if rateErr, retryAfterMs := r.governor.CheckAndReserveRate(acqKey, est); rateErr != pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED {
			me := PublicError(rateErr, retryAfterMs, 0)
			meta.TotalMs = roundMs(time.Since(totalStarted))
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
		}
	}

	// 3. Multi-dimension bounded concurrency & FIFO wait queue (releases on exit or cancellation).
	if r.governor != nil {
		release, qMs, acqErr := r.governor.Acquire(callCtx, acqKey)
		meta.QueueWaitMs = qMs
		if acqErr != pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED {
			me := PublicError(acqErr, 0, 0)
			meta.TotalMs = roundMs(time.Since(totalStarted))
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
		}
		defer release()
	}

	// 4. Build primary & optional compatibility-fallback payloads.
	var primaryBody, fallbackBody []byte
	if spec.Protocol == ProtocolResponses {
		primaryBody, fallbackBody, err = buildResponsesRequestBodies(
			resolved.Model.ModelId, opts.messages, opts.maxOutputTokens, opts.sampling, opts.stream,
		)
	} else {
		primaryBody, err = buildChatRequestBody(
			resolved.Model.ModelId, opts.messages, spec.PrimaryLimitKey, opts.maxOutputTokens, opts.sampling, opts.stream, true,
		)
		if err == nil && opts.allowCompat {
			fallbackBody, err = buildChatRequestBody(
				resolved.Model.ModelId, opts.messages, spec.AltLimitKey, opts.maxOutputTokens, opts.sampling, opts.stream, false,
			)
		}
	}
	if err != nil {
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID, 0, 0)
		meta.TotalMs = roundMs(time.Since(totalStarted))
		return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(codes.InvalidArgument, me.Message)}
	}

	client := r.transport.ClientFor(resolved.ExplicitAllowed)
	reqID := gateway.RequestID(ctx)
	if reqID == "" && opts.correlation != nil {
		reqID = opts.correlation.RequestId
	}

	// Unified attempt budget across compat fallback + safe network retries.
	maxNetworkRetries := 0
	maxAttempts := int32(1)
	if !opts.isProbe {
		retries := int(resolved.Model.MaxRetries)
		if retries < 0 {
			retries = 0
		}
		if retries > 3 {
			retries = 3
		}
		maxNetworkRetries = retries
		maxAttempts = int32(1 + retries)
		if opts.allowCompat && maxAttempts < 2 {
			// Allow at most 1 compat fallback (not network retry) unless caller capped budget to 1.
			maxAttempts = 2
		}
		if maxAttempts > MaxAttemptBudget {
			maxAttempts = MaxAttemptBudget
		}
		if opts.correlation != nil && opts.correlation.AttemptBudgetRemaining > 0 && opts.correlation.AttemptBudgetRemaining < maxAttempts {
			maxAttempts = opts.correlation.AttemptBudgetRemaining
		}
	}

	useFallbackPayload := false
	compatUsed := false
	networkRetries := 0
	var lastModelErr *pb.ModelError

	for meta.AttemptsUsed < maxAttempts {
		if callCtx.Err() != nil {
			errCode := pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT
			if errors.Is(ctx.Err(), context.Canceled) {
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED
			}
			me := PublicError(errCode, 0, 0)
			meta.TotalMs = roundMs(time.Since(totalStarted))
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
		}

		bodyBytes := primaryBody
		if useFallbackPayload && len(fallbackBody) > 0 {
			bodyBytes = fallbackBody
		}
		meta.AttemptsUsed++
		attemptStart := time.Now()
		tracedCtx, tr := newAttemptTrace(callCtx)

		httpReq, err := http.NewRequestWithContext(tracedCtx, http.MethodPost, spec.EndpointURL, bytes.NewReader(bodyBytes))
		if err != nil {
			me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID, 0, 0)
			meta.TotalMs = roundMs(time.Since(totalStarted))
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(codes.InvalidArgument, me.Message)}
		}
		httpReq.Header.Set("Authorization", "Bearer "+string(resolved.APIKey))
		httpReq.Header.Set("Content-Type", "application/json")
		if opts.stream {
			httpReq.Header.Set("Accept", "text/event-stream, application/json")
		} else {
			httpReq.Header.Set("Accept", "application/json")
		}
		if reqID != "" {
			httpReq.Header.Set("X-Request-Id", reqID)
		}

		resp, err := client.Do(httpReq)
		if err != nil {
			upstreamMs := roundMs(time.Since(attemptStart))
			meta.UpstreamMs += upstreamMs
			var errCode pb.ModelErrorCode
			switch {
			case errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled):
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED
			case errors.Is(err, context.DeadlineExceeded) || errors.Is(callCtx.Err(), context.DeadlineExceeded):
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT
				circuitUpstreamFault = true
			case isRedirectOrPolicyError(err):
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_ENDPOINT_FORBIDDEN
			default:
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE
				circuitUpstreamFault = true
			}
			r.traceAttempt(reqID, opts.taskLabel, meta, tr, 0, useFallbackPayload, "error", errCode.String(), upstreamMs)
			me := PublicError(errCode, 0, 0)
			lastModelErr = me
			if !opts.isProbe && me.Retryable && networkRetries < maxNetworkRetries && meta.AttemptsUsed < maxAttempts && callCtx.Err() == nil {
				if waitErr := r.sleepBackoff(callCtx, deadline, networkRetries, 0); waitErr == nil {
					networkRetries++
					if r.governor != nil {
						r.governor.RecordRetry()
					}
					continue
				}
			}
			meta.TotalMs = roundMs(time.Since(totalStarted))
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
		}

		if resp.StatusCode >= 400 {
			errSample, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			upstreamMs := roundMs(time.Since(attemptStart))
			meta.UpstreamMs += upstreamMs

			// Check bounded compatibility fallback on 400/422 (at most once, counts against budget).
			canCompat := !compatUsed && opts.allowCompat && len(fallbackBody) > 0 && meta.AttemptsUsed < maxAttempts &&
				((spec.Protocol == ProtocolResponses && (resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnprocessableEntity)) ||
					(spec.Protocol == ProtocolChatCompletions && shouldChatCompatFallback(resp.StatusCode, string(errSample))))
			if canCompat {
				compatUsed = true
				useFallbackPayload = true
				r.traceAttempt(reqID, opts.taskLabel, meta, tr, resp.StatusCode, false, "compat_fallback", "http_compat", upstreamMs)
				continue
			}

			errCode := classifyHTTPStatus(resp.StatusCode)
			if errCode == pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE || errCode == pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT {
				circuitUpstreamFault = true
			}
			retryAfterMs := parseRetryAfterMs(resp.Header, time.Now())
			r.traceAttempt(reqID, opts.taskLabel, meta, tr, resp.StatusCode, useFallbackPayload, "http_error", errCode.String(), upstreamMs)
			me := PublicError(errCode, retryAfterMs, int32(resp.StatusCode))
			lastModelErr = me

			// Safe network retry only for retryable HTTP statuses (429/408/5xx) when budget & deadline permit.
			if !opts.isProbe && me.Retryable && networkRetries < maxNetworkRetries && meta.AttemptsUsed < maxAttempts && callCtx.Err() == nil {
				if waitErr := r.sleepBackoff(callCtx, deadline, networkRetries, retryAfterMs); waitErr == nil {
					networkRetries++
					if r.governor != nil {
						r.governor.RecordRetry()
					}
					continue
				}
			}
			meta.TotalMs = roundMs(time.Since(totalStarted))
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
		}

		// Parse HTTP 2xx body (SSE streaming or JSON).
		ctype := resp.Header.Get("Content-Type")
		var parsed ParsedResult
		var parseErr error
		emittedDelta := false
		trackDelta := func(delta string) error {
			emittedDelta = true
			if opts.onDelta != nil {
				return opts.onDelta(delta)
			}
			return nil
		}

		if strings.Contains(strings.ToLower(ctype), "text/event-stream") {
			firstChunkRecorded := false
			parsed, parseErr = ParseSSEStream(io.LimitReader(resp.Body, maxResponseBodyBytes), spec.Protocol, func(delta string) error {
				if !firstChunkRecorded {
					firstChunkRecorded = true
					meta.FirstChunkMs = roundMs(time.Since(attemptStart))
				}
				return trackDelta(delta)
			})
			_ = resp.Body.Close()
		} else {
			rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxResponseBodyBytes))
			_ = resp.Body.Close()
			if readErr != nil {
				parseErr = readErr
			} else if isSSEContent(ctype, rawBody) {
				parsed, parseErr = ParseSSEStream(bytes.NewReader(rawBody), spec.Protocol, trackDelta)
			} else if spec.Protocol == ProtocolResponses {
				parsed, parseErr = ParseResponsesJSON(rawBody)
			} else {
				parsed, parseErr = ParseChatJSON(rawBody)
			}
			if parseErr == nil && meta.FirstChunkMs == 0 {
				meta.FirstChunkMs = tr.TTFBMs
			}
		}

		upstreamMs := roundMs(time.Since(attemptStart))
		meta.UpstreamMs += upstreamMs
		meta.TotalMs = roundMs(time.Since(totalStarted))

		if parseErr != nil {
			errCode := pb.ModelErrorCode_MODEL_ERROR_CODE_PROTOCOL_INVALID
			outcome := "invalid_response"
			if errors.Is(parseErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED
				outcome = "cancelled"
			} else if errors.Is(parseErr, context.DeadlineExceeded) || errors.Is(callCtx.Err(), context.DeadlineExceeded) {
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT
				outcome = "timeout"
				circuitUpstreamFault = true
			} else if !errors.Is(parseErr, errProtocolInvalid) {
				// Mid-stream transport disconnect/EOF before completion.
				errCode = pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE
				outcome = "stream_interrupted"
				circuitUpstreamFault = true
			}
			r.traceAttempt(reqID, opts.taskLabel, meta, tr, resp.StatusCode, useFallbackPayload, outcome, errCode.String(), upstreamMs)
			me := PublicError(errCode, 0, int32(resp.StatusCode))
			// Never retry once partial output has been streamed to the caller!
			if !opts.isProbe && !emittedDelta && me.Retryable && networkRetries < maxNetworkRetries && meta.AttemptsUsed < maxAttempts && callCtx.Err() == nil {
				if waitErr := r.sleepBackoff(callCtx, deadline, networkRetries, 0); waitErr == nil {
					networkRetries++
					if r.governor != nil {
						r.governor.RecordRetry()
					}
					continue
				}
			}
			return execOutcome{meta: meta, modelErr: me, grpcErr: status.Error(MapModelErrorToGRPC(me.Code), me.Message)}
		}

		// If non-streaming JSON succeeded on StreamComplete and caller allowed text deltas, emit text once.
		if opts.stream && !emittedDelta && opts.onDelta != nil {
			_ = opts.onDelta(parsed.Text)
		}

		normalizedUsage := NormalizeUsage(parsed.Usage)
		circuitSuccess = true
		if r.governor != nil {
			r.governor.RecordUsage(acqKey, normalizedUsage)
		}
		r.traceAttempt(reqID, opts.taskLabel, meta, tr, resp.StatusCode, useFallbackPayload, "ok", "", upstreamMs)
		return execOutcome{
			text:         parsed.Text,
			finishReason: parsed.FinishReason,
			usage:        normalizedUsage,
			meta:         meta,
		}
	}

	if lastModelErr == nil {
		lastModelErr = PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_BUDGET_EXHAUSTED, 0, 0)
	}
	meta.TotalMs = roundMs(time.Since(totalStarted))
	return execOutcome{meta: meta, modelErr: lastModelErr, grpcErr: status.Error(MapModelErrorToGRPC(lastModelErr.Code), lastModelErr.Message)}
}

func (r *Runtime) sleepBackoff(ctx context.Context, deadline time.Time, retryIdx int, retryAfterMs int32) error {
	var delay time.Duration
	if r.governor != nil {
		delay = r.governor.BackoffDuration(retryIdx, retryAfterMs)
	} else {
		delay = 250 * time.Millisecond
	}
	now := time.Now()
	if !deadline.IsZero() && !now.Add(delay).Before(deadline) {
		return context.DeadlineExceeded
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func mapResolveError(err error) execOutcome {
	switch {
	case errors.Is(err, models.ErrNoDefaultModel):
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_NO_DEFAULT_MODEL, 0, 0)
		return execOutcome{modelErr: me, grpcErr: status.Error(codes.FailedPrecondition, me.Message)}
	case errors.Is(err, models.ErrModelNotFound):
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID, 0, 0)
		return execOutcome{modelErr: me, grpcErr: status.Error(codes.NotFound, "model not found")}
	case errors.Is(err, models.ErrEndpointForbidden), errors.Is(err, models.ErrPolicyCrossProviderForbidden):
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_ENDPOINT_FORBIDDEN, 0, 0)
		return execOutcome{modelErr: me, grpcErr: status.Error(codes.FailedPrecondition, me.Message)}
	case errors.Is(err, models.ErrVaultUnavailable):
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_CONFIG_INVALID, 0, 0)
		return execOutcome{modelErr: me, grpcErr: status.Error(codes.Unavailable, "model service unavailable")}
	default:
		if _, ok := status.FromError(err); ok {
			return execOutcome{grpcErr: err}
		}
		me := PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE, 0, 0)
		return execOutcome{modelErr: me, grpcErr: status.Error(codes.Unavailable, me.Message)}
	}
}

func (r *Runtime) traceAttempt(
	reqID, task string,
	meta *pb.ModelExecutionMeta,
	tr *AttemptTrace,
	httpStatus int,
	compatFallback bool,
	outcome, errCode string,
	upstreamMs float64,
) {
	slog.Info("m7_trace",
		"event", "core_model_attempt",
		"service", "core",
		"request_id", reqID,
		"task_type", task,
		"config_id", meta.ConfigId,
		"config_version", meta.ConfigVersion,
		"model_id", meta.ModelId,
		"selection_policy", meta.SelectionPolicy,
		"selection_reason", meta.SelectionReason,
		"protocol", meta.Protocol,
		"attempt", meta.AttemptsUsed,
		"compat_fallback", compatFallback,
		"reused_conn", tr.ReusedConn,
		"dns_ms", tr.DNSMs,
		"connect_ms", tr.ConnectMs,
		"tls_ms", tr.TLSMs,
		"ttfb_ms", tr.TTFBMs,
		"upstream_ms", upstreamMs,
		"http_status", httpStatus,
		"outcome", outcome,
		"error_code", errCode,
	)
}
