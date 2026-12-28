package crud

import (
	"context"
	"errors"
	"fmt"
	"strings"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type Server struct {
	pb.UnimplementedCrudServiceServer
	db        *pgxpool.Pool
	validator *registry.Validator
}

func New(db *pgxpool.Pool, validator *registry.Validator) *Server {
	return &Server{db: db, validator: validator}
}

var (
	denied     = status.Error(codes.PermissionDenied, "record access denied")
	badRequest = status.Error(codes.InvalidArgument, "invalid record request")
	conflict   = status.Error(codes.Aborted, "record changed, refresh before retrying")
)

// Each request uses a fresh published snapshot and permissions, never the
// client view or a projection cached for another user.
type resource struct {
	table      string
	principal  gateway.Principal
	schema     registry.Snapshot
	active     map[string]map[string]any
	readable   map[string]map[string]any
	filterable map[string]map[string]any
	projection string
}

func (s *Server) run(ctx context.Context, name, operation string, fn func(pgx.Tx, resource) error) error {
	p, ok := gateway.FromContext(ctx)
	permission := "app:" + name + ":" + operation
	if !ok || p.Service != "bff" || p.Scope != "human" || !p.Allows(permission) {
		return denied
	}
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var revision int32
		var snap registry.Snapshot
		// Pipeline session settings and schema FOR SHARE lock in one Postgres round-trip.
		var setupBatch pgx.Batch
		setupBatch.Queue(`SELECT set_config('statement_timeout', '15s', true),
   set_config('lock_timeout', '3s', true),
   set_config('search_path', 'pg_catalog', true),
   set_config('TimeZone', 'UTC', true),
   set_config('DateStyle', 'ISO, YMD', true)`)
		// Publication locks this row FOR UPDATE before changing the physical table.
		setupBatch.Queue(`SELECT current_revision,data_schema,view_schema,action_schema
   FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2 FOR SHARE`, p.WorkspaceID, name)
		br := tx.SendBatch(ctx, &setupBatch)
		if _, err := br.Exec(); err != nil {
			_ = br.Close()
			return err
		}
		if err := br.QueryRow().Scan(&revision, &snap.Data, &snap.View, &snap.Action); err != nil {
			_ = br.Close()
			return err
		}
		if err := br.Close(); err != nil {
			return err
		}
		if revision < 1 || s.validator.Validate(name, revision, snap) != nil || snap.Data["softDelete"] != true {
			return status.Error(codes.FailedPrecondition, "invalid published schema")
		}
		current, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if !current.Allows(permission) {
			return denied
		}
		r := resource{table: pgx.Identifier{"app_data", name}.Sanitize(), principal: current, schema: snap}
		r.selectFields(name)
		return fn(tx, r)
	})
	return rpcError(err)
}

func (r *resource) selectFields(name string) {
	r.active = make(map[string]map[string]any)
	r.readable = make(map[string]map[string]any)
	r.filterable = make(map[string]map[string]any)
	var columns []string
	for _, raw := range r.schema.Data["fields"].([]any) {
		f := raw.(map[string]any)
		if f["deprecatedAt"] != nil {
			continue
		}
		field := f["name"].(string)
		r.active[field] = f
		key, _ := f["permissionKey"].(string)
		if !r.principal.AllowsFieldNamed(name, field, "read", key) {
			continue
		}
		r.readable[field] = f
		if r.principal.AllowsFieldNamed(name, field, "filter", key) {
			r.filterable[field] = f
		}
		ident := pgx.Identifier{field}.Sanitize()
		mask := r.principal.FieldMask(name, field)
		var col string
		if mask != gateway.MaskNone {
			col = gateway.MaskColumnSQL(ident, mask) + " AS " + ident
		} else {
			col = ident
			switch f["type"] {
			case "decimal":
				col += "::text AS " + ident
			case "datetime":
				col = `to_char(` + ident + `, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ` + ident
			}
		}
		columns = append(columns, col)
	}
	if len(columns) > 0 {
		r.projection = strings.Join(append(columns, "row_version"), ", ")
	}
}

func (s *Server) ListRecords(ctx context.Context, req *pb.ListRecordsRequest) (*pb.ListRecordsResponse, error) {
	if req.Page < 1 || req.PageSize < 1 || req.PageSize > 100 || (len(req.FiltersJson) > 0 && !validJSON(req.FiltersJson, 4)) {
		return nil, badRequest
	}
	out := new(pb.ListRecordsResponse)
	err := s.run(ctx, req.Resource, "read", func(tx pgx.Tx, r resource) error {
		where, order, args, err := listQuery(req, r.filterable, r.schema.View)
		if err != nil {
			return err
		}
		rowWhere, rowArgs, err := r.principal.RowFilterSQL(req.Resource, "read", "src", r.active, len(args))
		if err != nil {
			return err
		}
		if rowWhere != "" {
			where += " AND " + rowWhere
			args = append(args, rowArgs...)
		}
		// One SQL snapshot for count and page, including offsets past the last row.
		from := " FROM " + r.table + " AS src " + where
		query := "SELECT (SELECT count(*)" + from + "), COALESCE((SELECT json_agg(page.*) FROM (SELECT " +
			r.projection + from + " " + order + fmt.Sprintf(" LIMIT $%d OFFSET $%d", len(args)+1, len(args)+2) +
			") AS page), '[]'::json)"
		args = append(args, int64(req.PageSize), int64(req.Page-1)*int64(req.PageSize))
		return tx.QueryRow(ctx, query, args...).Scan(&out.Total, &out.ItemsJson)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func rpcError(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := status.FromError(err); ok {
		return err
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return status.Error(codes.NotFound, "resource or record not found")
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return status.FromContextError(err).Err()
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		switch pg.Code {
		case "23505":
			return status.Error(codes.AlreadyExists, "unique value already in use")
		case "23502", "23514":
			return invalidValue
		case "55P03", "40001", "40P01":
			return status.Error(codes.Aborted, "resource busy, refresh before retrying")
		case "57014":
			return status.Error(codes.DeadlineExceeded, "record operation timed out")
		case "42P01", "42703":
			return status.Error(codes.FailedPrecondition, "physical table does not match published schema")
		}
		if strings.HasPrefix(pg.Code, "22") {
			return invalidValue
		}
	}
	return status.Error(codes.Unavailable, "record service unavailable")
}
