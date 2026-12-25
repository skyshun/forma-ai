package readquery

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const queryTimeout = 5 * time.Second

type Server struct {
	pb.UnimplementedQueryServiceServer
	db        *pgxpool.Pool
	readonly  *pgxpool.Pool
	validator *registry.Validator
}

func New(db, readonly *pgxpool.Pool, validator *registry.Validator) *Server {
	return &Server{db: db, readonly: readonly, validator: validator}
}

func (s *Server) ExecuteReadQuery(ctx context.Context, req *pb.ExecuteReadQueryRequest) (*pb.ExecuteReadQueryResponse, error) {
	p, ok := gateway.FromContext(ctx)
	if !ok || !p.CanQuery() || !p.Allows("app:"+req.Resource+":read") || !p.Allows("app:"+req.Resource+":ai_query") {
		return nil, status.Error(codes.PermissionDenied, "query access denied")
	}
	var sessionUUID pgtype.UUID
	if req.ExpectedRevision < 1 || req.ExpectedSeq < 1 || sessionUUID.Scan(req.SessionId) != nil || len(req.PlanJson) == 0 {
		return nil, semanticErr("invalid read query request")
	}
	gateway.MutationTarget(ctx, req.Resource, req.SessionId)

	var compiled compiledPlan
	var revision int32
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'; SET LOCAL search_path=pg_catalog`); err != nil {
			return err
		}
		var expires time.Time
		err := tx.QueryRow(ctx, `SELECT expires_at FROM forma_sys.sys_ai_sessions
			WHERE workspace_id=$1 AND owner_id=$2 AND id=$3 AND status='open' FOR SHARE`,
			p.WorkspaceID, p.UserID, sessionUUID).Scan(&expires)
		if errors.Is(err, pgx.ErrNoRows) {
			return status.Error(codes.Aborted, "query context changed")
		}
		if err != nil {
			return err
		}
		current, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if !current.CanQuery() || !current.Allows("app:"+req.Resource+":read") || !current.Allows("app:"+req.Resource+":ai_query") {
			return status.Error(codes.PermissionDenied, "query access denied")
		}
		var matches bool
		err = tx.QueryRow(ctx, `SELECT seq=$3 AND content->>'intent'='query' AND content->>'resource'=$4
			AND clock_timestamp()<$5 FROM forma_sys.sys_ai_messages
			WHERE workspace_id=$1 AND session_id=$2 AND role='assistant' ORDER BY seq DESC LIMIT 1`,
			p.WorkspaceID, sessionUUID, req.ExpectedSeq, req.Resource, expires).Scan(&matches)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && !matches) {
			return status.Error(codes.Aborted, "query context changed")
		}
		if err != nil {
			return err
		}
		var snap registry.Snapshot
		err = tx.QueryRow(ctx, `SELECT current_revision,data_schema,view_schema,action_schema
			FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2 FOR SHARE`,
			p.WorkspaceID, req.Resource).Scan(&revision, &snap.Data, &snap.View, &snap.Action)
		if err != nil {
			return err
		}
		if revision < 1 || s.validator.Validate(req.Resource, revision, snap) != nil || snap.Data["softDelete"] != true {
			return status.Error(codes.FailedPrecondition, "invalid published schema")
		}
		if revision != req.ExpectedRevision {
			return status.Error(codes.Aborted, "resource revision changed")
		}
		compiled, err = compilePlan(req.Resource, snap.Data, current, req.PlanJson)
		return err
	})
	if err != nil {
		return nil, rpcError(err)
	}

	rowsJSON, count, truncated, err := s.runReadOnly(ctx, compiled)
	if err != nil {
		return nil, rpcError(err)
	}
	return &pb.ExecuteReadQueryResponse{
		Resource:  req.Resource,
		Revision:  revision,
		Columns:   compiled.columns,
		RowsJson:  rowsJSON,
		RowCount:  int32(count),
		Truncated: truncated,
	}, nil
}

func (s *Server) runReadOnly(ctx context.Context, compiled compiledPlan) ([]byte, int, bool, error) {
	if s.readonly == nil {
		return nil, 0, false, status.Error(codes.Unavailable, "read-only query pool unavailable")
	}
	qctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()
	tx, err := s.readonly.BeginTx(qctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, 0, false, err
	}
	defer tx.Rollback(context.Background())

	if _, err := tx.Exec(qctx, `SET LOCAL statement_timeout='5s'; SET LOCAL search_path=pg_catalog;
		SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO, YMD'`); err != nil {
		return nil, 0, false, err
	}
	rows, err := tx.Query(qctx, compiled.sql, compiled.args...)
	if err != nil {
		return nil, 0, false, err
	}
	defer rows.Close()

	var buf bytes.Buffer
	buf.WriteByte('[')
	count := 0
	truncated := false
	for rows.Next() {
		var row []byte
		if err := rows.Scan(&row); err != nil {
			return nil, 0, false, err
		}
		if count >= compiled.limit {
			truncated = true
			break
		}
		if count > 0 {
			buf.WriteByte(',')
		}
		buf.Write(row)
		count++
	}
	if err := rows.Err(); err != nil {
		return nil, 0, false, err
	}
	buf.WriteByte(']')
	return buf.Bytes(), count, truncated, nil
}

func rpcError(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := status.FromError(err); ok {
		return err
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return status.Error(codes.NotFound, "resource not found")
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return status.FromContextError(err).Err()
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		switch pg.Code {
		case "57014":
			return status.Error(codes.DeadlineExceeded, "read query timed out")
		case "25006", "42501":
			return status.Error(codes.PermissionDenied, "read-only query denied")
		case "55P03", "40001", "40P01":
			return status.Error(codes.Aborted, "resource busy, retry later")
		case "42P01", "42703":
			return status.Error(codes.FailedPrecondition, "physical table does not match published schema")
		}
		if strings.HasPrefix(pg.Code, "22") {
			return semanticErr("invalid query value")
		}
	}
	return status.Error(codes.Unavailable, "query service unavailable")
}
