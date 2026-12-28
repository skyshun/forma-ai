// Command m7bench runs the real Go internal/modelgateway runtime (TransportManager,
// Governor, Runtime, protocols) alongside lightweight in-memory AiSessionService and
// RegistryService fixtures for isolated, apples-to-apples Group C benchmarking.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/modelgateway"
	"github.com/forma-ai/forma/services/core-engine/internal/models"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type fixedResolver struct {
	baseURL string
}

func (r fixedResolver) ResolveForGateway(_ context.Context, _ gateway.Principal, _ string) (models.ResolvedGatewayConfig, error) {
	return models.ResolvedGatewayConfig{
		Model: &pb.ModelConfig{
			Id:             "fixed",
			ModelId:        "m7-stub",
			BaseUrl:        r.baseURL,
			Version:        1,
			TimeoutSeconds: 15,
			MaxRetries:     0,
			Enabled:        true,
			IsDefault:      true,
		},
		APIKey:          []byte("synthetic-only"),
		ExplicitAllowed: true,
	}, nil
}

func (r fixedResolver) AuditProbeResult(_ context.Context, _ gateway.Principal, _ string, _ int32, _ bool) error {
	return nil
}

type fixtureServer struct {
	pb.UnimplementedAiSessionServiceServer
	pb.UnimplementedRegistryServiceServer
	pb.UnimplementedModelGatewayServiceServer
	runtime *modelgateway.Runtime
	svcKey  string
}

func (s *fixtureServer) principalFromMD(ctx context.Context) (gateway.Principal, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	first := func(k string) string {
		if vals := md.Get(k); len(vals) > 0 {
			return vals[0]
		}
		return ""
	}
	svc := first("x-forma-service")
	key := first("x-forma-service-key")
	if svc != "ai_gateway" || (s.svcKey != "" && key != s.svcKey) {
		return gateway.Principal{}, status.Error(codes.Unauthenticated, "invalid service key")
	}
	auth := first("authorization")
	userID := strings.TrimPrefix(auth, "Bearer ")
	if userID == "" {
		return gateway.Principal{}, status.Error(codes.Unauthenticated, "missing bearer token")
	}
	return gateway.Principal{
		UserID:      userID,
		WorkspaceID: "default",
		Service:     svc,
		Scope:       "route",
	}, nil
}

func (s *fixtureServer) GetSession(ctx context.Context, req *pb.GetSessionRequest) (*pb.GetSessionResponse, error) {
	if _, err := s.principalFromMD(ctx); err != nil {
		return nil, err
	}
	return &pb.GetSessionResponse{
		Session: &pb.AiSession{SessionId: req.SessionId, Status: "open"},
	}, nil
}

func (s *fixtureServer) AppendTurn(ctx context.Context, req *pb.AppendTurnRequest) (*pb.AppendTurnResponse, error) {
	if _, err := s.principalFromMD(ctx); err != nil {
		return nil, err
	}
	return &pb.AppendTurnResponse{
		Session: &pb.AiSession{SessionId: req.SessionId, Status: "open", LastSeq: 2},
	}, nil
}

func (s *fixtureServer) ListResources(ctx context.Context, _ *pb.ListResourcesRequest) (*pb.ListResourcesResponse, error) {
	if _, err := s.principalFromMD(ctx); err != nil {
		return nil, err
	}
	return &pb.ListResourcesResponse{}, nil
}

func (s *fixtureServer) Complete(ctx context.Context, req *pb.CompleteRequest) (*pb.CompleteResponse, error) {
	p, err := s.principalFromMD(ctx)
	if err != nil {
		return nil, err
	}
	if !p.AuthorizeModelGateway(req) {
		return nil, status.Error(codes.PermissionDenied, "permission denied")
	}
	if err := modelgateway.ValidateCompleteRequest(req); err != nil {
		return nil, err
	}
	return s.runtime.Complete(ctx, p, req)
}

func (s *fixtureServer) StreamComplete(req *pb.StreamCompleteRequest, stream pb.ModelGatewayService_StreamCompleteServer) error {
	ctx := stream.Context()
	p, err := s.principalFromMD(ctx)
	if err != nil {
		return err
	}
	if !p.AuthorizeModelGateway(req) {
		return status.Error(codes.PermissionDenied, "permission denied")
	}
	if err := modelgateway.ValidateStreamCompleteRequest(req); err != nil {
		return err
	}
	sink := modelgateway.NewStreamSink(stream.Send, modelgateway.AllowStreamTextDeltas(req))
	return s.runtime.StreamComplete(ctx, p, req, sink)
}

func main() {
	addr := flag.String("addr", "127.0.0.1:18082", "gRPC listen address")
	baseURL := flag.String("base-url", "http://127.0.0.1:18081/v1", "model stub base URL")
	quiet := flag.Bool("quiet", true, "discard per-request info logs during benchmark")
	flag.Parse()

	if *quiet {
		slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	}

	tm := modelgateway.NewTransportManager()
	govCfg := modelgateway.LoadGovernorConfig(os.Getenv)
	gov := modelgateway.NewGovernor(govCfg)
	rt := modelgateway.NewRuntimeWithGovernor(fixedResolver{baseURL: *baseURL}, tm, gov)

	srv := grpc.NewServer()
	fix := &fixtureServer{runtime: rt, svcKey: os.Getenv("CORE_AI_GATEWAY_KEY")}
	pb.RegisterAiSessionServiceServer(srv, fix)
	pb.RegisterRegistryServiceServer(srv, fix)
	pb.RegisterModelGatewayServiceServer(srv, fix)

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "m7bench listen %s: %v\n", *addr, err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		drainCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = rt.Shutdown(drainCtx)
		srv.GracefulStop()
	}()

	if err := srv.Serve(ln); err != nil {
		fmt.Fprintf(os.Stderr, "m7bench serve: %v\n", err)
		os.Exit(1)
	}
}
