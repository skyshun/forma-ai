package models

import (
	"context"
	"errors"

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

func (s *Server) ResolveModel(ctx context.Context, r *pb.ResolveModelRequest) (*pb.ResolveModelResponse, error) {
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
		return nil, err
	}
	return resp, nil
}

func (s *Server) ReportModelTest(ctx context.Context, r *pb.ReportModelTestRequest) (*pb.ReportModelTestResponse, error) {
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
	return &pb.ReportModelTestResponse{}, err
}
