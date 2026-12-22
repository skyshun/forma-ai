// Package proposal owns the immutable preview and human approval workflow.
package proposal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	shared "github.com/forma-ai/forma/contracts"
	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/contracts"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type Server struct {
	pb.UnimplementedProposalServiceServer
	db, sandbox *pgxpool.Pool
	cache       *redis.Client
	validator   *registry.Validator
	inputs      map[string]*contracts.Validator
}

func New(db, sandbox *pgxpool.Pool, cache *redis.Client, v *registry.Validator) (*Server, error) {
	if db == nil || sandbox == nil || db.Config().ConnConfig.Database == sandbox.Config().ConnConfig.Database || v == nil {
		return nil, errors.New("a separate preview database and registry validator are required")
	}
	s := &Server{db: db, sandbox: sandbox, cache: cache, validator: v, inputs: make(map[string]*contracts.Validator)}
	for _, kind := range []string{"create", "approve", "reject", "rollback"} {
		name := kind + "-proposal-input"
		b, err := shared.Schemas.ReadFile("json-schema/" + name + ".json")
		if err != nil {
			return nil, err
		}
		s.inputs[kind], err = contracts.Compile(name, b)
		if err != nil {
			return nil, fmt.Errorf("compile %s: %w", name, err)
		}
	}
	return s, nil
}

var (
	keyPattern  = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
	idPattern   = regexp.MustCompile(`(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	badInput    = status.Error(codes.InvalidArgument, "invalid proposal input")
	forbidden   = status.Error(codes.PermissionDenied, "proposal access denied")
	stale       = status.Error(codes.Aborted, "resource revision changed")
	invalidPlan = status.Error(codes.FailedPrecondition, "invalid or obsolete plan")
)

func rpcError(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := status.FromError(err); ok {
		return err
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return status.FromContextError(err).Err()
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		switch pg.Code {
		case "55P03", "40P01", "40001":
			return status.Error(codes.Aborted, "resource busy, check proposal status before retrying")
		case "57014":
			return status.Error(codes.DeadlineExceeded, "statement timeout")
		}
		return status.Error(codes.FailedPrecondition, "database rejected schema change")
	}
	return status.Error(codes.Unavailable, "proposal service unavailable")
}

func (s *Server) CreateProposal(ctx context.Context, r *pb.CreateProposalRequest) (*pb.CreateProposalResponse, error) {
	var input map[string]any
	if !utf8.Valid(r.ProposalJson) || json.Unmarshal(r.ProposalJson, &input) != nil ||
		s.inputs["create"].Validate(input) != nil || strings.TrimSpace(input["summary"].(string)) == "" {
		return nil, badInput
	}
	out, err := s.submit(ctx, r.IdempotencyKey, input, 0)
	if err != nil {
		return nil, rpcError(err)
	}
	return &pb.CreateProposalResponse{Proposal: out}, nil
}

func (s *Server) CreateRollbackProposal(ctx context.Context, r *pb.CreateRollbackProposalRequest) (*pb.CreateRollbackProposalResponse, error) {
	if r.BaseRevision == nil || r.TargetRevision == nil {
		return nil, badInput
	}
	input := map[string]any{"resource": r.Resource, "baseRevision": float64(*r.BaseRevision), "targetRevision": float64(*r.TargetRevision)}
	if s.inputs["rollback"].Validate(input) != nil {
		return nil, badInput
	}
	out, err := s.submit(ctx, r.IdempotencyKey, input, *r.TargetRevision)
	if err != nil {
		return nil, rpcError(err)
	}
	return &pb.CreateRollbackProposalResponse{Proposal: out}, nil
}

func (s *Server) GetProposal(ctx context.Context, r *pb.GetProposalRequest) (*pb.GetProposalResponse, error) {
	p, ok := gateway.FromContext(ctx)
	if !ok || p.Service != "bff" || p.Scope != "human" {
		return nil, forbidden
	}
	if !idPattern.MatchString(r.ProposalId) {
		return nil, badInput
	}
	row, err := readProposal(s.db.QueryRow(ctx, selectPlan+" WHERE workspace_id=$1 AND id=$2", p.WorkspaceID, r.ProposalId))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, status.Error(codes.NotFound, "proposal not found")
	}
	if err != nil {
		return nil, rpcError(err)
	}
	if !p.Allows("sys:schema:approve") && (row.Owner != p.UserID || !p.Allows("sys:schema:propose")) {
		return nil, forbidden
	}
	gateway.MutationTarget(ctx, row.Resource, row.ID)
	return &pb.GetProposalResponse{Proposal: row.summary(false)}, nil
}

func (s *Server) ApproveAndApplyProposal(ctx context.Context, r *pb.ApproveAndApplyProposalRequest) (*pb.ApproveAndApplyProposalResponse, error) {
	row, err := s.decide(ctx, r.ProposalId, r.BaseRevision, r.PlanHash, nil)
	if err != nil {
		return nil, rpcError(err)
	}
	return &pb.ApproveAndApplyProposalResponse{Result: &pb.RevisionResult{Resource: row.Resource, NewRevision: *row.Result, Status: row.Status}}, nil
}

func (s *Server) RejectProposal(ctx context.Context, r *pb.RejectProposalRequest) (*pb.RejectProposalResponse, error) {
	row, err := s.decide(ctx, r.ProposalId, r.BaseRevision, r.PlanHash, &r.Reason)
	if err != nil {
		return nil, rpcError(err)
	}
	return &pb.RejectProposalResponse{Proposal: row.summary(false)}, nil
}
