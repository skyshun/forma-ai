package platform

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync/atomic"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"google.golang.org/grpc"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

type snapshot struct {
	Status string          `json:"status"`
	Checks map[string]bool `json:"checks"`
}

type server struct {
	state  atomic.Pointer[snapshot]
	health *health.Server
	rpc    *grpc.Server
	http   *http.Server
}

// A health Watch has no natural end. Cancel just those streams on shutdown
// so long-lived monitoring clients cannot consume the entire drain timeout.
type watchStream struct {
	grpc.ServerStream
	ctx context.Context
}

func (s watchStream) Context() context.Context { return s.ctx }

func newServer(lifetime context.Context, auth *gateway.Server, registry pb.RegistryServiceServer, proposals pb.ProposalServiceServer, records pb.CrudServiceServer, queries pb.QueryServiceServer, exports pb.ExportServiceServer, sessions pb.AiSessionServiceServer, models pb.ModelServiceServer, modelGateway pb.ModelGatewayServiceServer, admin pb.AdminServiceServer, threads pb.CopilotThreadServiceServer) *server {
	watch := func(srv any, stream grpc.ServerStream, info *grpc.StreamServerInfo, handler grpc.StreamHandler) error {
		if info.FullMethod != healthpb.Health_Watch_FullMethodName {
			return auth.Stream(srv, stream, info, handler)
		}
		ctx, cancel := context.WithCancel(stream.Context())
		defer cancel()
		stop := context.AfterFunc(lifetime, cancel)
		defer stop()
		return handler(srv, watchStream{stream, ctx})
	}
	s := &server{health: health.NewServer(), rpc: grpc.NewServer(grpc.StreamInterceptor(watch), grpc.UnaryInterceptor(auth.Unary))}
	s.publish(nil)
	healthpb.RegisterHealthServer(s.rpc, s.health)
	if auth != nil && registry != nil {
		pb.RegisterAuthServiceServer(s.rpc, auth)
	}
	if registry != nil {
		pb.RegisterRegistryServiceServer(s.rpc, registry)
	}
	if proposals != nil {
		pb.RegisterProposalServiceServer(s.rpc, proposals)
	}
	if records != nil {
		pb.RegisterCrudServiceServer(s.rpc, records)
	}
	if queries != nil {
		pb.RegisterQueryServiceServer(s.rpc, queries)
	}
	if exports != nil {
		pb.RegisterExportServiceServer(s.rpc, exports)
	}
	if sessions != nil {
		pb.RegisterAiSessionServiceServer(s.rpc, sessions)
	}
	if models != nil {
		pb.RegisterModelServiceServer(s.rpc, models)
	}
	if modelGateway != nil {
		pb.RegisterModelGatewayServiceServer(s.rpc, modelGateway)
	}
	if admin != nil {
		pb.RegisterAdminServiceServer(s.rpc, admin)
	}
	if threads != nil {
		pb.RegisterCopilotThreadServiceServer(s.rpc, threads)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"service": "forma-core-engine", "status": "ok", "timestamp": time.Now().UTC()})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		state := s.state.Load()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if state.Status != "ready" {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		_ = json.NewEncoder(w).Encode(state)
	})
	s.http = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}
	return s
}

func (s *server) publish(results map[string]bool) {
	ready := len(results) > 0
	for _, ok := range results {
		ready = ready && ok
	}
	state := &snapshot{Status: "not_ready", Checks: results}
	status := healthpb.HealthCheckResponse_NOT_SERVING
	if ready {
		state.Status = "ready"
		status = healthpb.HealthCheckResponse_SERVING
	}
	prev := s.state.Swap(state)
	if prev == nil || prev.Status != state.Status {
		s.health.SetServingStatus("", status)
		slog.Info("core readiness", "status", state.Status, "checks", state.Checks)
	}
}

// Probe once per interval, independently of the number of HTTP/gRPC clients.
func probe(ctx context.Context, checks Checks) map[string]bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	type result struct {
		name string
		ok   bool
	}
	ch := make(chan result, len(checks))
	results := make(map[string]bool, len(checks))
	for name, check := range checks {
		results[name] = false
		go func() { ch <- result{name, check(ctx) == nil} }()
	}
	for range checks {
		select {
		case <-ctx.Done():
			return results
		case r := <-ch:
			results[r.name] = r.ok
		}
	}
	return results
}

// ServeModelGateway runs a least-privilege standalone gRPC server exposing ONLY
// ModelGatewayService and health endpoints (zero CRUD/Proposal/Admin/ModelService RPCs).
func ServeModelGateway(ctx context.Context, httpLn, rpcLn net.Listener, checks Checks, auth *gateway.Server, modelGateway pb.ModelGatewayServiceServer) error {
	return Serve(ctx, httpLn, rpcLn, checks, auth, nil, nil, nil, nil, nil, nil, nil, modelGateway, nil, nil)
}

func Serve(ctx context.Context, httpLn, rpcLn net.Listener, checks Checks, auth *gateway.Server, registry pb.RegistryServiceServer, proposals pb.ProposalServiceServer, records pb.CrudServiceServer, queries pb.QueryServiceServer, exports pb.ExportServiceServer, sessions pb.AiSessionServiceServer, models pb.ModelServiceServer, modelGateway pb.ModelGatewayServiceServer, admin pb.AdminServiceServer, threads pb.CopilotThreadServiceServer) error {
	ctx, cancel := context.WithCancel(ctx)
	s := newServer(ctx, auth, registry, proposals, records, queries, exports, sessions, models, modelGateway, admin, threads)
	defer cancel()
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(3 * time.Second)
		defer ticker.Stop()
		for {
			s.publish(probe(ctx, checks))
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	errs := make(chan error, 2)
	go func() { errs <- s.http.Serve(httpLn) }()
	go func() { errs <- s.rpc.Serve(rpcLn) }()
	slog.Info("core listening", "http", httpLn.Addr(), "grpc", rpcLn.Addr())
	var err error
	select {
	case <-ctx.Done():
	case err = <-errs:
	}
	cancel()
	<-stopped
	s.publish(nil)
	s.health.Shutdown()
	deadline, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	drained := make(chan struct{})
	go func() { s.rpc.GracefulStop(); close(drained) }()
	if e := s.http.Shutdown(deadline); e != nil {
		s.http.Close()
		err = errors.Join(err, e)
	}
	select {
	case <-drained:
	case <-deadline.Done():
		s.rpc.Stop()
		err = errors.Join(err, deadline.Err())
	}
	return err
}
