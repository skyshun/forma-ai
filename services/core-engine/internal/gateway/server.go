package gateway

import (
	"context"
	"crypto/rand"
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

var (
	unauthenticated  = status.Error(codes.Unauthenticated, "authentication required")
	denied           = status.Error(codes.PermissionDenied, "permission denied")
	unavailable      = status.Error(codes.Unavailable, "identity service unavailable")
	requestIDPattern = regexp.MustCompile("^[A-Za-z0-9_-]{8,64}$")
)

type Server struct {
	pb.UnimplementedAuthServiceServer
	db        *pgxpool.Pool
	auditDB   *pgxpool.Pool
	cfg       Config
	dummyHash []byte
	logins    chan struct{}
}

// WithAuditDB configures a dedicated pool for non-transactional successful read-RPC
// audit inserts so high-concurrency AI reads do not stall CRUD WAL commits.
func (s *Server) WithAuditDB(db *pgxpool.Pool) *Server {
	s.auditDB = db
	return s
}

func (s *Server) okAuditPool() *pgxpool.Pool {
	if s.auditDB != nil {
		return s.auditDB
	}
	return s.db
}

func New(db *pgxpool.Pool, cfg Config) *Server {
	dummy, _ := bcrypt.GenerateFromPassword([]byte(rand.Text()), bcrypt.DefaultCost)
	return &Server{db: db, cfg: cfg, dummyHash: dummy, logins: make(chan struct{}, 4)}
}

func single(md metadata.MD, key string) string {
	values := md.Get(key)
	if len(values) != 1 {
		return ""
	}
	return values[0]
}

type authStream struct {
	grpc.ServerStream
	ctx context.Context
}

func (s authStream) Context() context.Context { return s.ctx }

func roundMs(d time.Duration) float64 {
	return float64(d.Microseconds()) / 1000.0
}

func rpcTimeout(fullMethod string) time.Duration {
	if strings.HasPrefix(fullMethod, "/forma.v1.ModelGatewayService/") {
		return 180 * time.Second
	}
	return 30 * time.Second
}

func (s *Server) Stream(srv any, ss grpc.ServerStream, info *grpc.StreamServerInfo, next grpc.StreamHandler) error {
	if strings.HasPrefix(info.FullMethod, "/grpc.health.v1.Health/") {
		return next(srv, ss)
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(ss.Context(), rpcTimeout(info.FullMethod))
	defer cancel()
	md, _ := metadata.FromIncomingContext(ctx)
	service := single(md, "x-forma-service")
	id := single(md, "x-request-id")
	if !requestIDPattern.MatchString(id) {
		id = rand.Text()
	}
	_ = ss.SetHeader(metadata.Pairs("x-request-id", id))
	logRPC := func(caller, resource, result string) {
		slog.Info("m7_trace",
			"event", "core_rpc",
			"service", "core",
			"request_id", id,
			"caller_service", caller,
			"method", info.FullMethod,
			"resource", resource,
			"grpc_code", result,
			"stream", true,
			"elapsed_ms", roundMs(time.Since(started)),
		)
	}
	if !s.cfg.authenticatedService(service, single(md, "x-forma-service-key")) {
		slog.Warn("service authentication rejected", "method", info.FullMethod, "request_id", id)
		if s.db != nil {
			e := event{actor: "anonymous", service: "unknown", action: info.FullMethod, resource: "core", requestID: id}
			if err := e.failure(ctx, s.db, "Unauthenticated"); err != nil {
				slog.Error("service rejection audit unavailable", "request_id", id)
			}
		}
		logRPC("unknown", "core", codes.Unauthenticated.String())
		return unauthenticated
	}
	e := event{actor: "anonymous", service: service, action: info.FullMethod, resource: "core", requestID: id}
	raw, ok := strings.CutPrefix(single(md, "authorization"), "Bearer ")
	if !ok {
		logRPC(service, e.resource, codes.Unauthenticated.String())
		if e.failure(ctx, s.db, "Unauthenticated") != nil {
			return unavailable
		}
		return unauthenticated
	}
	p, err := s.principal(ctx, service, raw)
	if err != nil {
		code := status.Code(err).String()
		logRPC(service, e.resource, code)
		if e.failure(ctx, s.db, code) != nil {
			return unavailable
		}
		return err
	}
	e.actor = p.UserID
	if p.Export != nil {
		e.resource = p.Export.Resource
		e.target = p.Export.ActionID
	}
	ctx = context.WithValue(ctx, auditKey{}, &e)
	ctx = context.WithValue(ctx, principalKey{}, p)
	err = next(srv, authStream{ss, ctx})
	result := status.Code(err).String()
	logRPC(service, e.resource, result)
	if err != nil {
		if e.failure(ctx, s.db, result) != nil {
			return unavailable
		}
		return err
	}
	if !e.transactional && e.record(ctx, s.okAuditPool(), result) != nil {
		return unavailable
	}
	return nil
}

func (s *Server) Unary(ctx context.Context, req any, info *grpc.UnaryServerInfo, next grpc.UnaryHandler) (any, error) {
	if strings.HasPrefix(info.FullMethod, "/grpc.health.v1.Health/") {
		return next(ctx, req)
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout(info.FullMethod))
	defer cancel()
	md, _ := metadata.FromIncomingContext(ctx)
	service := single(md, "x-forma-service")
	id := single(md, "x-request-id")
	if !requestIDPattern.MatchString(id) {
		id = rand.Text()
	}
	_ = grpc.SetHeader(ctx, metadata.Pairs("x-request-id", id))
	logRPC := func(caller, resource, result string) {
		slog.Info("m7_trace",
			"event", "core_rpc",
			"service", "core",
			"request_id", id,
			"caller_service", caller,
			"method", info.FullMethod,
			"resource", resource,
			"grpc_code", result,
			"stream", false,
			"elapsed_ms", roundMs(time.Since(started)),
		)
	}
	if !s.cfg.authenticatedService(service, single(md, "x-forma-service-key")) {
		slog.Warn("service authentication rejected", "method", info.FullMethod, "request_id", id)
		if s.db != nil {
			e := event{actor: "anonymous", service: "unknown", action: info.FullMethod, resource: "core", requestID: id}
			if err := e.failure(ctx, s.db, "Unauthenticated"); err != nil {
				slog.Error("service rejection audit unavailable", "request_id", id)
			}
		}
		logRPC("unknown", "core", codes.Unauthenticated.String())
		return nil, unauthenticated
	}
	e := event{actor: "anonymous", service: service, action: info.FullMethod, resource: "core", requestID: id}
	if q, ok := req.(*pb.CheckPermissionRequest); ok && validGrant(q.PermissionCode) {
		e.target = q.PermissionCode
	}
	if q, ok := req.(*pb.IssueDelegationRequest); ok && validDelegation(q.Scope) {
		e.target = q.Scope
		if q.Scope == "export" && actionIDPattern.MatchString(q.ActionId) {
			e.target = "export:" + q.ActionId
		}
	}
	if r, ok := req.(interface{ GetResource() string }); ok && validResource(r.GetResource()) {
		e.resource = r.GetResource()
	}
	resp, err := s.dispatch(ctx, req, md, &e, next)
	result := status.Code(err).String()
	if r, ok := resp.(*pb.CheckPermissionResponse); ok && r != nil && !r.Allowed {
		result = "PermissionDenied"
	}
	logRPC(service, e.resource, result)
	if err != nil {
		if e.failure(ctx, s.db, result) != nil {
			return nil, unavailable
		}
		return nil, err
	}
	if r, ok := resp.(*pb.LoginResponse); ok {
		c, err := s.cfg.verify(r.AccessToken, bff)
		if err != nil {
			return nil, unauthenticated
		}
		e.actor = c.Subject
	}
	if !e.transactional && e.record(ctx, s.okAuditPool(), result) != nil {
		return nil, unavailable
	}
	return resp, nil
}

func (s *Server) dispatch(ctx context.Context, req any, md metadata.MD, e *event, next grpc.UnaryHandler) (any, error) {
	if _, ok := req.(*pb.LoginRequest); ok {
		if e.service != bff {
			return nil, denied
		}
		return next(ctx, req)
	}
	var raw string
	if r, ok := req.(*pb.VerifyTokenRequest); ok {
		if e.service != bff || len(md.Get("authorization")) != 0 {
			return nil, denied
		}
		raw = r.AccessToken
	} else {
		var ok bool
		raw, ok = strings.CutPrefix(single(md, "authorization"), "Bearer ")
		if !ok {
			return nil, unauthenticated
		}
	}
	p, err := s.principal(ctx, e.service, raw)
	if err != nil {
		return nil, err
	}
	e.actor = p.UserID
	if !p.authorize(req) {
		return nil, denied
	}
	ctx = context.WithValue(ctx, auditKey{}, e)
	return next(context.WithValue(ctx, principalKey{}, p), req)
}

func (s *Server) Login(ctx context.Context, r *pb.LoginRequest) (*pb.LoginResponse, error) {
	email, err := normalizeEmail(r.Email)
	if err != nil || len(r.Password) == 0 || len(r.Password) > 72 {
		return nil, unauthenticated
	}
	select {
	case s.logins <- struct{}{}:
		defer func() { <-s.logins }()
	default:
		return nil, status.Error(codes.ResourceExhausted, "login busy")
	}
	var id, hash string
	var version int64
	err = s.db.QueryRow(ctx, `SELECT id::text,password_hash,auth_version FROM forma_sys.sys_users
 WHERE workspace_id=$1 AND lower(email)=$2 AND status='active'`, workspace, email).Scan(&id, &hash, &version)
	if errors.Is(err, pgx.ErrNoRows) {
		hash = string(s.dummyHash)
	} else if err != nil {
		return nil, unavailable
	}
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(r.Password)) != nil || id == "" {
		return nil, unauthenticated
	}
	expiry := time.Now().UTC().Add(s.cfg.ttl).Truncate(time.Second)
	raw, err := s.cfg.issue(id, version, bff, "human", expiry)
	if err != nil {
		return nil, unavailable
	}
	return &pb.LoginResponse{AccessToken: raw, ExpiresAt: expiry.Format(time.RFC3339)}, nil
}

func (s *Server) VerifyToken(ctx context.Context, _ *pb.VerifyTokenRequest) (*pb.VerifyTokenResponse, error) {
	p, ok := FromContext(ctx)
	if !ok {
		return nil, unauthenticated
	}
	return &pb.VerifyTokenResponse{Valid: true, UserId: p.UserID, WorkspaceId: workspace, Roles: p.Roles, Permissions: p.Permissions}, nil
}

func (s *Server) CheckPermission(ctx context.Context, r *pb.CheckPermissionRequest) (*pb.CheckPermissionResponse, error) {
	p, ok := FromContext(ctx)
	if !ok {
		return nil, unauthenticated
	}
	if !p.Allows(r.PermissionCode) {
		return &pb.CheckPermissionResponse{Reason: "permission denied"}, nil
	}
	return &pb.CheckPermissionResponse{Allowed: true}, nil
}

func (s *Server) IssueDelegation(ctx context.Context, r *pb.IssueDelegationRequest) (*pb.IssueDelegationResponse, error) {
	p, ok := FromContext(ctx)
	if !ok || !p.authorize(r) || !s.cfg.hasAIService() {
		return nil, denied
	}
	expiry := time.Now().UTC().Add(time.Minute).Truncate(time.Second)
	if p.expires.Before(expiry) {
		expiry = p.expires.UTC()
	}
	var bind *ExportBinding
	if r.Scope == "export" {
		bind = &ExportBinding{
			Resource: r.Resource,
			ActionID: r.ActionId,
			Revision: r.ExpectedRevision,
			Filter:   r.FilterHash,
		}
	}
	raw, err := s.cfg.issueBound(p.UserID, p.version, ai, r.Scope, expiry, bind)
	if err != nil {
		return nil, unavailable
	}
	return &pb.IssueDelegationResponse{AccessToken: raw, ExpiresAt: expiry.Format(time.RFC3339)}, nil
}
