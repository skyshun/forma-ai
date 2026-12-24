package exportsvc

import (
	"bytes"
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const exportTimeout = 15 * time.Second

type Server struct {
	pb.UnimplementedExportServiceServer
	db        *pgxpool.Pool
	readonly  *pgxpool.Pool
	validator *registry.Validator
}

func New(db, readonly *pgxpool.Pool, validator *registry.Validator) *Server {
	return &Server{db: db, readonly: readonly, validator: validator}
}

func (s *Server) StreamExport(req *pb.StreamExportRequest, stream pb.ExportService_StreamExportServer) error {
	ctx := stream.Context()
	p, ok := gateway.FromContext(ctx)
	if !ok || !p.AuthorizeExport(req) {
		return denied
	}
	expectedHash := FilterHash(req.SortField, req.SortDir, req.FiltersJson)
	if subtle.ConstantTimeCompare([]byte(expectedHash), []byte(p.Export.Filter)) != 1 {
		return denied
	}
	gateway.MutationTarget(ctx, req.Resource, req.ActionId)

	var spec exportSpec
	var revision int32
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'; SET LOCAL search_path=pg_catalog`); err != nil {
			return err
		}
		var snap registry.Snapshot
		err := tx.QueryRow(ctx, `SELECT current_revision,data_schema,view_schema,action_schema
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
		current, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if !current.AuthorizeExport(req) {
			return denied
		}
		spec, err = buildExportSpec(req, snap, current)
		return err
	})
	if err != nil {
		return rpcError(err)
	}
	return rpcError(s.streamReadOnly(ctx, req, revision, spec, stream))
}

func (s *Server) streamReadOnly(ctx context.Context, req *pb.StreamExportRequest, revision int32, spec exportSpec, stream pb.ExportService_StreamExportServer) error {
	if s.readonly == nil {
		return status.Error(codes.Unavailable, "read-only export pool unavailable")
	}
	qctx, cancel := context.WithTimeout(ctx, exportTimeout)
	defer cancel()
	tx, err := s.readonly.BeginTx(qctx, pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	})
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())

	if _, err := tx.Exec(qctx, `SET LOCAL statement_timeout='15s'; SET LOCAL search_path=pg_catalog;
		SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO, YMD'`); err != nil {
		return err
	}

	limitPlusOne := int64(spec.maxRows + 1)
	countArgs := append(append([]any(nil), spec.args...), limitPlusOne)
	countSQL := fmt.Sprintf("SELECT count(*) FROM (SELECT 1 FROM %s AS src %s LIMIT $%d) AS c", spec.table, spec.where, len(countArgs))
	var boundedCount int64
	if err := tx.QueryRow(qctx, countSQL, countArgs...).Scan(&boundedCount); err != nil {
		return err
	}
	if boundedCount > int64(spec.maxRows) {
		return status.Error(codes.FailedPrecondition, "export row limit exceeded")
	}

	if err := stream.Send(&pb.StreamExportResponse{
		Payload: &pb.StreamExportResponse_Header{
			Header: &pb.ExportHeader{
				Resource:    req.Resource,
				DisplayName: spec.display,
				ActionId:    req.ActionId,
				Revision:    revision,
				MaxRows:     int32(spec.maxRows),
				TotalRows:   int32(boundedCount),
				Columns:     spec.columns,
			},
		},
	}); err != nil {
		return err
	}
	if boundedCount == 0 {
		return nil
	}

	dataArgs := append(append([]any(nil), spec.args...), limitPlusOne)
	dataSQL := fmt.Sprintf(
		"SELECT row_to_json(t.*) FROM (SELECT %s FROM %s AS src %s %s LIMIT $%d) AS t",
		spec.projection, spec.table, spec.where, spec.order, len(dataArgs),
	)
	rows, err := tx.Query(qctx, dataSQL, dataArgs...)
	if err != nil {
		return err
	}
	defer rows.Close()

	var buf bytes.Buffer
	batchCount := 0
	totalSent := 0
	flush := func() error {
		if batchCount == 0 {
			return nil
		}
		buf.WriteByte(']')
		payload := append([]byte(nil), buf.Bytes()...)
		buf.Reset()
		batchCount = 0
		return stream.Send(&pb.StreamExportResponse{
			Payload: &pb.StreamExportResponse_RowsJson{RowsJson: payload},
		})
	}

	for rows.Next() {
		if err := qctx.Err(); err != nil {
			return err
		}
		var row []byte
		if err := rows.Scan(&row); err != nil {
			return err
		}
		totalSent++
		if totalSent > spec.maxRows {
			return status.Error(codes.FailedPrecondition, "export row limit exceeded")
		}
		if batchCount == 0 {
			buf.WriteByte('[')
		} else {
			buf.WriteByte(',')
		}
		buf.Write(row)
		batchCount++
		if batchCount >= BatchSize {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return flush()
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
			return status.Error(codes.DeadlineExceeded, "export timed out")
		case "25006", "42501":
			return status.Error(codes.PermissionDenied, "read-only export denied")
		case "55P03", "40001", "40P01":
			return status.Error(codes.Aborted, "resource busy, retry later")
		case "42P01", "42703":
			return status.Error(codes.FailedPrecondition, "physical table does not match published schema")
		}
		if strings.HasPrefix(pg.Code, "22") {
			return invalidFilter
		}
	}
	return status.Error(codes.Unavailable, "export service unavailable")
}
