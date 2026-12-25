package registry

import (
	"context"
	"encoding/json"
	"errors"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type Server struct {
	pb.UnimplementedRegistryServiceServer
	db        *pgxpool.Pool
	cache     *redis.Client
	validator *Validator
}

func (s *Server) Validator() *Validator { return s.validator }

func New(db *pgxpool.Pool, cache *redis.Client) (*Server, error) {
	v, err := NewValidator()
	if err != nil {
		return nil, err
	}
	return &Server{db: db, cache: cache, validator: v}, nil
}

var (
	unavailable     = status.Error(codes.Unavailable, "registry unavailable")
	invalidSnapshot = status.Error(codes.FailedPrecondition, "invalid published schema")
)

func (s *Server) ListResources(ctx context.Context, _ *pb.ListResourcesRequest) (*pb.ListResourcesResponse, error) {
	p, ok := gateway.FromContext(ctx)
	if !ok || p.WorkspaceID == "" {
		return nil, status.Error(codes.Unauthenticated, "authentication required")
	}
	// No cached lists or user-specific responses. Read summary columns only.
	rows, err := s.db.Query(ctx, `
		SELECT resource, display_name,
		       CASE WHEN jsonb_typeof(data_schema->'description') = 'string'
		            THEN data_schema->>'description' ELSE '' END, current_revision
		FROM forma_sys.sys_schemas WHERE workspace_id=$1 ORDER BY resource`, p.WorkspaceID)
	if err != nil {
		return nil, unavailable
	}
	defer rows.Close()
	out := &pb.ListResourcesResponse{}
	for rows.Next() {
		item := new(pb.ResourceSummary)
		if err := rows.Scan(&item.Resource, &item.DisplayName, &item.Description, &item.Revision); err != nil {
			return nil, unavailable
		}
		if p.Allows("app:"+item.Resource+":read") && (!p.CanQuery() || p.Allows("app:"+item.Resource+":ai_query")) {
			if item.Revision < 1 {
				return nil, invalidSnapshot
			}
			out.Resources = append(out.Resources, item)
		}
	}
	if rows.Err() != nil {
		return nil, unavailable
	}
	return out, nil
}

func (s *Server) GetResourceSchemas(ctx context.Context, req *pb.GetResourceSchemasRequest) (*pb.GetResourceSchemasResponse, error) {
	p, ok := gateway.FromContext(ctx)
	if !ok || p.WorkspaceID == "" {
		return nil, status.Error(codes.Unauthenticated, "authentication required")
	}
	resource := req.GetResource()
	if !p.Allows("app:"+resource+":read") || (p.CanQuery() && !p.Allows("app:"+resource+":ai_query")) {
		return nil, status.Error(codes.PermissionDenied, "permission denied")
	}
	revision, data, err := s.load(ctx, p.WorkspaceID, resource)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, status.Error(codes.NotFound, "resource not found")
	}
	if err != nil {
		return nil, unavailable
	}
	var docs []map[string]any
	if revision < 1 || json.Unmarshal(data, &docs) != nil || len(docs) != len(layers) {
		return nil, invalidSnapshot
	}
	snapshot := Snapshot{Data: docs[0], View: docs[1], Action: docs[2]}
	if err := s.validator.Validate(resource, revision, snapshot); err != nil {
		// A schema error can contain the name or value of a protected field.
		return nil, invalidSnapshot
	}
	visible := project(snapshot, p)
	out := &pb.GetResourceSchemasResponse{Resource: resource, Revision: revision}
	out.DataSchemaJson, err = json.Marshal(visible.Data)
	if err == nil {
		out.ViewSchemaJson, err = json.Marshal(visible.View)
	}
	if err == nil {
		out.ActionSchemaJson, err = json.Marshal(visible.Action)
	}
	if err != nil {
		return nil, status.Error(codes.Internal, "cannot encode schema")
	}
	return out, nil
}
