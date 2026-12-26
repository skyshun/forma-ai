package models

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var (
	invalid     = status.Error(codes.InvalidArgument, "invalid model configuration")
	missing     = status.Error(codes.NotFound, "model not found")
	unavailable = status.Error(codes.Unavailable, "model service unavailable")
	conflict    = status.Error(codes.Aborted, "model version changed")
	denied      = status.Error(codes.PermissionDenied, "permission denied")
	active      = status.Error(codes.FailedPrecondition, "change or clear the default model first")
)

func (s *Server) run(ctx context.Context, request any, fn func(tx pgx.Tx, workspace string) error) error {
	p, ok := gateway.FromContext(ctx)
	if !ok || !p.MayAccessModel(request) {
		return denied
	}
	if s.vault == nil {
		return unavailable
	}
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		switch request.(type) {
		case *pb.SaveModelRequest, *pb.DeleteModelRequest, *pb.SetDefaultModelRequest:
			// Serialize all configuration mutations, including the initially empty workspace.
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('forma:models:' || $1::text,0))`, p.WorkspaceID); err != nil {
				return err
			}
		}
		principal, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if !principal.MayAccessModel(request) {
			return denied
		}
		return fn(tx, p.WorkspaceID)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return missing
	}
	if _, ok := status.FromError(err); !ok {
		return unavailable
	}
	return err
}

const columns = `id::text,name,base_url,model_id,key_mask,timeout_seconds,max_retries,enabled,is_default,version`

func scan(row pgx.Row, extra ...any) (*pb.ModelConfig, error) {
	m := new(pb.ModelConfig)
	dest := []any{&m.Id, &m.Name, &m.BaseUrl, &m.ModelId, &m.KeyMask, &m.TimeoutSeconds, &m.MaxRetries, &m.Enabled, &m.IsDefault, &m.Version}
	return m, row.Scan(append(dest, extra...)...)
}

func (s *Server) ListModels(ctx context.Context, r *pb.ListModelsRequest) (*pb.ListModelsResponse, error) {
	resp := new(pb.ListModelsResponse)
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		rows, err := tx.Query(ctx, `SELECT `+columns+` FROM forma_sys.sys_models WHERE workspace_id=$1 ORDER BY created_at,id`, w)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			model, err := scan(rows)
			if err != nil {
				return err
			}
			resp.Models = append(resp.Models, model)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return gateway.AuditRecord(ctx, tx, "ai_model", "")
	})
	return resp, err
}

func roundMs(d time.Duration) float64 {
	return float64(d.Microseconds()) / 1000.0
}

func (s *Server) ResolveModel(ctx context.Context, r *pb.ResolveModelRequest) (*pb.ResolveModelResponse, error) {
	started := time.Now()
	if s.disableLegacyResolve {
		slog.Info("m7_trace",
			"event", "core_model_resolve",
			"service", "core",
			"request_id", gateway.RequestID(ctx),
			"by_default", r.Id == "",
			"outcome", "revoked",
			"grpc_code", codes.PermissionDenied.String(),
			"tx_ms", roundMs(time.Since(started)),
		)
		return nil, denied
	}
	var resp *pb.ResolveModelResponse
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		query := `SELECT ` + columns + `,key_ciphertext FROM forma_sys.sys_models WHERE workspace_id=$1 AND `
		var row pgx.Row
		if r.Id == "" {
			row = tx.QueryRow(ctx, query+"is_default AND enabled", w)
		} else {
			if !uuid.MatchString(r.Id) {
				return invalid
			}
			row = tx.QueryRow(ctx, query+"id=$2", w, r.Id)
		}
		var encrypted []byte
		model, err := scan(row, &encrypted)
		if errors.Is(err, pgx.ErrNoRows) && r.Id == "" {
			return status.Error(codes.FailedPrecondition, "no default model configured")
		}
		if err != nil {
			return err
		}
		gateway.MutationTarget(ctx, "ai_model", model.Id)
		if !s.isAllowed(model.BaseUrl) {
			return unavailable
		}
		key, err := s.vault.Open(nil, nil, encrypted, aad(w, model.Id, model.BaseUrl))
		if err != nil {
			return unavailable
		}
		resp = &pb.ResolveModelResponse{Model: model, ApiKey: string(key)}
		return gateway.AuditModel(ctx, tx, model.Id, model.Version, true)
	})
	if err != nil {
		slog.Info("m7_trace",
			"event", "core_model_resolve",
			"service", "core",
			"request_id", gateway.RequestID(ctx),
			"by_default", r.Id == "",
			"outcome", "error",
			"grpc_code", status.Code(err).String(),
			"tx_ms", roundMs(time.Since(started)),
		)
		return nil, err
	}
	slog.Info("m7_trace",
		"event", "core_model_resolve",
		"service", "core",
		"request_id", gateway.RequestID(ctx),
		"config_id", resp.Model.Id,
		"config_version", resp.Model.Version,
		"model_id", resp.Model.ModelId,
		"by_default", r.Id == "",
		"outcome", "ok",
		"grpc_code", codes.OK.String(),
		"tx_ms", roundMs(time.Since(started)),
	)
	return resp, nil
}

func (s *Server) ReportModelTest(ctx context.Context, r *pb.ReportModelTestRequest) (*pb.ReportModelTestResponse, error) {
	started := time.Now()
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		if !uuid.MatchString(r.Id) || r.Version < 1 {
			return invalid
		}
		var version int32
		if err := tx.QueryRow(ctx, `SELECT version FROM forma_sys.sys_models WHERE workspace_id=$1 AND id=$2`, w, r.Id).Scan(&version); err != nil {
			return err
		}
		// A concurrent edit does not invalidate an already completed test of an earlier version.
		if r.Version > version {
			return conflict
		}
		return gateway.AuditModel(ctx, tx, r.Id, r.Version, r.Success)
	})
	outcome := "ok"
	if err != nil {
		outcome = "error"
	}
	slog.Info("m7_trace",
		"event", "core_model_test_report",
		"service", "core",
		"request_id", gateway.RequestID(ctx),
		"config_id", r.Id,
		"config_version", r.Version,
		"probe_success", r.Success,
		"outcome", outcome,
		"grpc_code", status.Code(err).String(),
		"tx_ms", roundMs(time.Since(started)),
	)
	return &pb.ReportModelTestResponse{}, err
}

// ResolvedGatewayConfig holds decrypted model credentials strictly inside Go Core memory.
// It is never serialized to gRPC responses, logs, or external callers.
type ResolvedGatewayConfig struct {
	Model           *pb.ModelConfig
	APIKey          []byte
	ExplicitAllowed bool
}

var (
	// ErrNoDefaultModel indicates the workspace has no enabled default model.
	ErrNoDefaultModel = errors.New("no default model configured")
	// ErrEndpointForbidden indicates the stored base_url violates outbound policy.
	ErrEndpointForbidden = errors.New("model endpoint forbidden")
	// ErrVaultUnavailable indicates CORE_MODEL_KEY is absent or invalid.
	ErrVaultUnavailable = errors.New("model vault unavailable")
	// ErrModelNotFound indicates the requested model_config_id does not exist in workspace.
	ErrModelNotFound = errors.New("model config not found")
)

// ResolveForGateway resolves and decrypts a workspace model configuration inside
// a short DB transaction that closes BEFORE any outbound HTTP call starts.
// Unlike legacy ResolveModel, it continues to operate when CORE_DISABLE_LEGACY_MODEL_RESOLVE=1
// because decrypted credentials never leave the Go Core process.
func (s *Server) ResolveForGateway(ctx context.Context, p gateway.Principal, configID string) (ResolvedGatewayConfig, error) {
	if s.vault == nil || s.db == nil {
		return ResolvedGatewayConfig{}, ErrVaultUnavailable
	}
	if configID != "" && !uuid.MatchString(configID) {
		return ResolvedGatewayConfig{}, invalid
	}
	var out ResolvedGatewayConfig
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		query := `SELECT ` + columns + `,key_ciphertext FROM forma_sys.sys_models WHERE workspace_id=$1 AND `
		var row pgx.Row
		if configID == "" {
			row = tx.QueryRow(ctx, query+"is_default AND enabled", p.WorkspaceID)
		} else {
			row = tx.QueryRow(ctx, query+"id=$2", p.WorkspaceID, configID)
		}
		var encrypted []byte
		model, err := scan(row, &encrypted)
		if errors.Is(err, pgx.ErrNoRows) {
			if configID == "" {
				return ErrNoDefaultModel
			}
			return ErrModelNotFound
		}
		if err != nil {
			return err
		}
		if !s.isAllowed(model.BaseUrl) {
			return ErrEndpointForbidden
		}
		key, err := s.vault.Open(nil, nil, encrypted, aad(p.WorkspaceID, model.Id, model.BaseUrl))
		if err != nil {
			return ErrVaultUnavailable
		}
		base := strings.TrimRight(strings.TrimSpace(model.BaseUrl), "/")
		out = ResolvedGatewayConfig{
			Model:           model,
			APIKey:          key,
			ExplicitAllowed: s.allowed[base],
		}
		return nil
	})
	if err != nil {
		return ResolvedGatewayConfig{}, err
	}
	return out, nil
}

// AuditProbeResult records a Go-gateway ProbeModel outcome in sys_audit_logs
// inside a short transaction after the outbound probe finishes.
func (s *Server) AuditProbeResult(ctx context.Context, p gateway.Principal, configID string, version int32, success bool) error {
	if s.db == nil || !uuid.MatchString(configID) || version < 1 {
		return nil
	}
	auditCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	return pgx.BeginFunc(auditCtx, s.db, func(tx pgx.Tx) error {
		return gateway.AuditModel(auditCtx, tx, configID, version, success)
	})
}
