package modelgateway

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Executor performs the actual outbound provider execution behind the frozen
// ModelGatewayService contract (implemented in M7-06 / M7-07).
type Executor interface {
	Complete(ctx context.Context, principal gateway.Principal, req *pb.CompleteRequest) (*pb.CompleteResponse, error)
	StreamComplete(ctx context.Context, principal gateway.Principal, req *pb.StreamCompleteRequest, sink *StreamSink) error
	ProbeModel(ctx context.Context, principal gateway.Principal, req *pb.ProbeModelRequest) (*pb.ProbeModelResponse, error)
}

// StreamSink enforces frozen M7-05 stream invariants:
//   - strictly monotonic seq >= 1
//   - zero text_delta events when plain-text streaming is not permitted
//   - at most one terminal event (done, cancelled, or error)
type StreamSink struct {
	mu              sync.Mutex
	send            func(*pb.StreamCompleteResponse) error
	allowTextDeltas bool
	seq             int64
	terminated      bool
}

// NewStreamSink constructs a StreamSink bound to a gRPC send callback.
func NewStreamSink(send func(*pb.StreamCompleteResponse) error, allowTextDeltas bool) *StreamSink {
	return &StreamSink{send: send, allowTextDeltas: allowTextDeltas}
}

// EmitProgress sends a non-terminal progress event (never counted as first meaningful content).
func (s *StreamSink) EmitProgress(step, label string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.terminated {
		return errors.New("stream already terminated")
	}
	s.seq++
	return s.send(&pb.StreamCompleteResponse{
		Seq: s.seq,
		Event: &pb.StreamCompleteResponse_Progress{
			Progress: &pb.ModelStreamProgress{Step: step, Label: label},
		},
	})
}

// EmitTextDelta sends a verified plain-text delta chunk. Calls when plain-text
// streaming is disallowed (e.g. JSON_OBJECT or emit_text_deltas=false) are dropped.
func (s *StreamSink) EmitTextDelta(delta string) error {
	if delta == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.terminated {
		return errors.New("stream already terminated")
	}
	if !s.allowTextDeltas {
		return nil
	}
	s.seq++
	return s.send(&pb.StreamCompleteResponse{
		Seq: s.seq,
		Event: &pb.StreamCompleteResponse_TextDelta{
			TextDelta: &pb.ModelStreamDelta{Delta: delta},
		},
	})
}

// EmitTerminal sends the single terminal event for the stream. Subsequent calls
// return an error so no stream can ever produce duplicate terminal states.
func (s *StreamSink) EmitTerminal(term *pb.ModelStreamTerminal) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.terminated {
		return errors.New("stream already terminated")
	}
	if term == nil {
		term = &pb.ModelStreamTerminal{
			Status:       pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_ERROR,
			FinishReason: pb.ModelFinishReason_MODEL_FINISH_REASON_ERROR,
			Error:        PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE, 0, 0),
		}
	}
	term.Usage = NormalizeUsage(term.Usage)
	s.terminated = true
	s.seq++
	return s.send(&pb.StreamCompleteResponse{
		Seq: s.seq,
		Event: &pb.StreamCompleteResponse_Terminal{
			Terminal: term,
		},
	})
}

// Terminated reports whether a terminal event has already been emitted.
func (s *StreamSink) Terminated() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.terminated
}

// Server serves ModelGatewayService with strict authorization, live grant
// verification, request validation, and sanitized m7_trace telemetry.
type Server struct {
	pb.UnimplementedModelGatewayServiceServer
	db              *pgxpool.Pool
	executor        Executor
	principalLookup func(context.Context) (gateway.Principal, bool)
}

// New constructs a ModelGatewayService server. Passing nil executor keeps the
// contract boundary active while reporting runtime disabled until M7-06 wires it.
func New(db *pgxpool.Pool, executor Executor) *Server {
	return &Server{db: db, executor: executor, principalLookup: gateway.FromContext}
}

func roundMs(d time.Duration) float64 {
	return float64(d.Microseconds()) / 1000.0
}

// authorizeAndRefresh checks the delegation principal and, when backed by DB,
// refreshes live account status and grants in a short transaction that closes
// BEFORE any outbound model network call begins.
func (s *Server) authorizeAndRefresh(ctx context.Context, req any) (gateway.Principal, error) {
	lookup := s.principalLookup
	if lookup == nil {
		lookup = gateway.FromContext
	}
	p, ok := lookup(ctx)
	if !ok || !p.AuthorizeModelGateway(req) {
		return gateway.Principal{}, errDenied
	}
	if s.db == nil {
		return p, nil
	}
	var refreshed gateway.Principal
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var err error
		refreshed, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if !refreshed.AuthorizeModelGateway(req) {
			return errDenied
		}
		return nil
	})
	if err != nil {
		if _, ok := status.FromError(err); ok {
			return gateway.Principal{}, err
		}
		return gateway.Principal{}, errAuthRefresh
	}
	return refreshed, nil
}

func (s *Server) Complete(ctx context.Context, req *pb.CompleteRequest) (*pb.CompleteResponse, error) {
	started := time.Now()
	p, err := s.authorizeAndRefresh(ctx, req)
	if err != nil {
		s.trace("complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, err, started)
		return nil, err
	}
	if err := ValidateCompleteRequest(req); err != nil {
		s.trace("complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, err, started)
		return nil, err
	}
	deadline, ok := EffectiveDeadline(ctx, time.Now(), p.Expires(), req.GetCorrelation().GetDeadlineMs(), 0)
	if !ok {
		s.trace("complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, errExpired, started)
		return nil, errExpired
	}
	if s.executor == nil {
		s.trace("complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, errNotEnabled, started)
		return nil, errNotEnabled
	}
	callCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	resp, err := s.executor.Complete(callCtx, p, req)
	if err != nil {
		s.trace("complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, err, started)
		return nil, err
	}
	if resp == nil {
		resp = &pb.CompleteResponse{}
	}
	resp.Usage = NormalizeUsage(resp.Usage)
	s.trace("complete", TaskTypeLabel(req.GetTaskType()), ctx, resp.Meta, nil, started)
	return resp, nil
}

func (s *Server) StreamComplete(req *pb.StreamCompleteRequest, stream pb.ModelGatewayService_StreamCompleteServer) error {
	started := time.Now()
	ctx := stream.Context()
	p, err := s.authorizeAndRefresh(ctx, req)
	if err != nil {
		s.trace("stream_complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, err, started)
		return err
	}
	if err := ValidateStreamCompleteRequest(req); err != nil {
		s.trace("stream_complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, err, started)
		return err
	}
	deadline, ok := EffectiveDeadline(ctx, time.Now(), p.Expires(), req.GetCorrelation().GetDeadlineMs(), 0)
	if !ok {
		s.trace("stream_complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, errExpired, started)
		return errExpired
	}
	if s.executor == nil {
		s.trace("stream_complete", TaskTypeLabel(req.GetTaskType()), ctx, nil, errNotEnabled, started)
		return errNotEnabled
	}
	callCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()

	var meta *pb.ModelExecutionMeta
	sink := NewStreamSink(func(ev *pb.StreamCompleteResponse) error {
		if term := ev.GetTerminal(); term != nil && term.Meta != nil {
			meta = term.Meta
		}
		return stream.Send(ev)
	}, AllowStreamTextDeltas(req))

	err = s.executor.StreamComplete(callCtx, p, req, sink)
	if err != nil {
		if !sink.Terminated() && ctx.Err() == nil {
			if errors.Is(err, context.Canceled) || status.Code(err) == codes.Canceled {
				_ = sink.EmitTerminal(&pb.ModelStreamTerminal{
					Status:       pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_CANCELLED,
					FinishReason: pb.ModelFinishReason_MODEL_FINISH_REASON_CANCELLED,
					Error:        PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED, 0, 0),
				})
			} else {
				_ = sink.EmitTerminal(&pb.ModelStreamTerminal{
					Status:       pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_ERROR,
					FinishReason: pb.ModelFinishReason_MODEL_FINISH_REASON_ERROR,
					Error:        PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE, 0, 0),
				})
			}
		}
		if callCtx.Err() != nil && status.Code(err) == codes.Unknown {
			err = status.FromContextError(callCtx.Err()).Err()
		}
		s.trace("stream_complete", TaskTypeLabel(req.GetTaskType()), ctx, meta, err, started)
		return err
	}
	if !sink.Terminated() {
		// Contract violation by executor: guarantee a single terminal error event.
		_ = sink.EmitTerminal(&pb.ModelStreamTerminal{
			Status:       pb.ModelStreamTerminalStatus_MODEL_STREAM_TERMINAL_STATUS_ERROR,
			FinishReason: pb.ModelFinishReason_MODEL_FINISH_REASON_ERROR,
			Error:        PublicError(pb.ModelErrorCode_MODEL_ERROR_CODE_PROTOCOL_INVALID, 0, 0),
		})
	}
	s.trace("stream_complete", TaskTypeLabel(req.GetTaskType()), ctx, meta, nil, started)
	return nil
}

func (s *Server) ProbeModel(ctx context.Context, req *pb.ProbeModelRequest) (*pb.ProbeModelResponse, error) {
	started := time.Now()
	p, err := s.authorizeAndRefresh(ctx, req)
	if err != nil {
		s.trace("probe_model", "model_test", ctx, nil, err, started)
		return nil, err
	}
	if err := ValidateProbeModelRequest(req); err != nil {
		s.trace("probe_model", "model_test", ctx, nil, err, started)
		return nil, err
	}
	deadline, ok := EffectiveDeadline(ctx, time.Now(), p.Expires(), req.GetCorrelation().GetDeadlineMs(), 0)
	if !ok {
		s.trace("probe_model", "model_test", ctx, nil, errExpired, started)
		return nil, errExpired
	}
	if s.executor == nil {
		s.trace("probe_model", "model_test", ctx, nil, errNotEnabled, started)
		return nil, errNotEnabled
	}
	callCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	resp, err := s.executor.ProbeModel(callCtx, p, req)
	if err != nil {
		s.trace("probe_model", "model_test", ctx, nil, err, started)
		return nil, err
	}
	if resp == nil {
		resp = &pb.ProbeModelResponse{}
	}
	resp.Usage = NormalizeUsage(resp.Usage)
	s.trace("probe_model", "model_test", ctx, resp.Meta, nil, started)
	return resp, nil
}

func (s *Server) trace(rpcName, task string, ctx context.Context, meta *pb.ModelExecutionMeta, err error, started time.Time) {
	outcome := "ok"
	if err != nil {
		outcome = "error"
	}
	var configID, modelID string
	var configVersion int32
	if meta != nil {
		configID = meta.ConfigId
		configVersion = meta.ConfigVersion
		modelID = meta.ModelId
	}
	slog.Info("m7_trace",
		"event", "core_model_gateway",
		"service", "core",
		"request_id", gateway.RequestID(ctx),
		"rpc", rpcName,
		"task_type", task,
		"config_id", configID,
		"config_version", configVersion,
		"model_id", modelID,
		"outcome", outcome,
		"grpc_code", status.Code(err).String(),
		"elapsed_ms", roundMs(time.Since(started)),
	)
}
