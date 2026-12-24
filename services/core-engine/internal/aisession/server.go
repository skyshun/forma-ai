// Package aisession stores only request references and authorized route summaries.
package aisession

import (
	"context"
	"errors"
	"slices"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type Server struct {
	pb.UnimplementedAiSessionServiceServer
	db *pgxpool.Pool
}

func New(db *pgxpool.Pool) *Server { return &Server{db: db} }

var (
	denied  = status.Error(codes.PermissionDenied, "permission denied")
	missing = status.Error(codes.NotFound, "session not found")
	invalid = status.Error(codes.InvalidArgument, "invalid turn")
)

type operation struct {
	id            string
	create, close bool
	turn          *pb.AppendTurnRequest
}

func (s *Server) CreateSession(ctx context.Context, _ *pb.CreateSessionRequest) (*pb.CreateSessionResponse, error) {
	session, err := s.run(ctx, operation{create: true})
	return &pb.CreateSessionResponse{Session: session}, err
}

func (s *Server) GetSession(ctx context.Context, req *pb.GetSessionRequest) (*pb.GetSessionResponse, error) {
	session, err := s.run(ctx, operation{id: req.SessionId})
	return &pb.GetSessionResponse{Session: session}, err
}

func (s *Server) AppendTurn(ctx context.Context, req *pb.AppendTurnRequest) (*pb.AppendTurnResponse, error) {
	session, err := s.run(ctx, operation{id: req.SessionId, turn: req})
	return &pb.AppendTurnResponse{Session: session}, err
}

func (s *Server) CloseSession(ctx context.Context, req *pb.CloseSessionRequest) (*pb.CloseSessionResponse, error) {
	session, err := s.run(ctx, operation{id: req.SessionId, close: true})
	return &pb.CloseSessionResponse{Session: session}, err
}

func (s *Server) run(ctx context.Context, op operation) (*pb.AiSession, error) {
	p, ok := gateway.FromContext(ctx)
	readOnly := !op.create && !op.close && op.turn == nil
	if !ok || p.Service != "ai" || (p.Scope != "route" && !(readOnly && (p.CanGenerate() || p.CanQuery()))) {
		return nil, denied
	}
	var uuid pgtype.UUID
	if !op.create && uuid.Scan(op.id) != nil {
		return nil, missing
	}
	session := &pb.AiSession{}
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var expiry time.Time
		var err error
		if op.create {
			err = tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_ai_sessions (workspace_id,owner_id)
				VALUES ($1,$2) RETURNING id,status,expires_at`, p.WorkspaceID, p.UserID).
				Scan(&session.SessionId, &session.Status, &expiry)
		} else {
			err = tx.QueryRow(ctx, `SELECT id,status,expires_at FROM forma_sys.sys_ai_sessions
				WHERE workspace_id=$1 AND owner_id=$2 AND id=$3 AND expires_at>clock_timestamp()
				FOR UPDATE`, p.WorkspaceID, p.UserID, uuid).Scan(&session.SessionId, &session.Status, &expiry)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return missing
		}
		if err != nil {
			return err
		}
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if p.Scope == "generate" && !p.CanGenerate() {
			return denied
		}
		if !time.Now().Before(expiry) {
			return missing
		}
		session.ExpiresAt = expiry.UTC().Format(time.RFC3339)
		// This reflects the owner's current rights. A route token itself cannot submit.
		session.CanPropose = slices.Contains(p.Permissions, "sys:schema:propose")
		session.CanGenerate = p.CanGenerate()
		session.CanQuery = p.CanQuery()
		if !op.create {
			// Read after acquiring the session lock so concurrent turns see the winner's sequence.
			err = tx.QueryRow(ctx, `SELECT seq,coalesce(content->>'resource',''),coalesce(content->>'intent','')
				FROM forma_sys.sys_ai_messages WHERE workspace_id=$1 AND session_id=$2 AND role='assistant'
				ORDER BY seq DESC LIMIT 1`,
				p.WorkspaceID, session.SessionId).Scan(&session.LastSeq, &session.LastResource, &session.LastIntent)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if session.LastResource != "" && !p.Allows("app:"+session.LastResource+":read") {
				// A revoked patch target must not be mistaken for a new resource.
				session.LastResource = ""
				session.LastIntent = ""
			}
		}
		if op.turn != nil {
			if err = appendTurn(ctx, tx, p, session, op.turn); err != nil {
				return err
			}
		}
		if op.close {
			session.Status = "closed"
		}
		if op.turn != nil || op.close {
			_, err = tx.Exec(ctx, `UPDATE forma_sys.sys_ai_sessions SET status=$3,updated_at=clock_timestamp()
				WHERE workspace_id=$1 AND id=$2`, p.WorkspaceID, session.SessionId, session.Status)
			if err != nil {
				return err
			}
		}
		return gateway.AuditRecord(ctx, tx, "ai_session", session.SessionId)
	})
	if err != nil {
		if _, ok := status.FromError(err); ok {
			return nil, err
		}
		return nil, status.Error(codes.Unavailable, "session service unavailable")
	}
	return session, nil
}

func appendTurn(ctx context.Context, tx pgx.Tx, p gateway.Principal, session *pb.AiSession, req *pb.AppendTurnRequest) error {
	if session.Status != "open" {
		return status.Error(codes.FailedPrecondition, "session closed")
	}
	if req.ExpectedSeq != session.LastSeq {
		return status.Error(codes.Aborted, "stale session")
	}
	switch req.Intent {
	case "query":
		if req.Resource == "" {
			return invalid
		}
	case "change":
		if !session.CanPropose {
			return denied
		}
	case "clarify", "refuse":
		if req.Resource != "" {
			return invalid
		}
	default:
		return invalid
	}
	if req.Resource != "" {
		if !p.Allows("app:" + req.Resource + ":read") {
			return denied
		}
		var published bool
		err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM forma_sys.sys_schemas
			WHERE workspace_id=$1 AND resource=$2)`, p.WorkspaceID, req.Resource).Scan(&published)
		if err != nil {
			return err
		}
		if !published {
			return denied
		}
	}
	// The request_id column is the only reference to the user's input.
	_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_ai_messages
		(workspace_id,session_id,seq,role,content,request_id) VALUES
		($1,$2,$3::bigint+1,'user','{}',$4),
		($1,$2,$3::bigint+2,'assistant',jsonb_build_object('intent',$5::text,'resource',$6::text),$4)`,
		p.WorkspaceID, session.SessionId, session.LastSeq, gateway.RequestID(ctx), req.Intent, req.Resource)
	if err != nil {
		return err
	}
	session.LastSeq += 2
	session.LastResource = req.Resource
	session.LastIntent = req.Intent
	return nil
}
