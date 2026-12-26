package platform

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/status"
)

func TestInvalidConfig(t *testing.T) {
	values := map[string]string{"REDIS_URL": "redis://localhost:6379", "CORE_DATABASE_URL": "postgres://admin:secret@localhost/db", "CORE_READONLY_DATABASE_URL": "postgres://forma_readonly@localhost/db"}
	for _, key := range []string{"CORE_DATABASE_URL", "CORE_READONLY_DATABASE_URL", "CORE_PREVIEW_DATABASE_URL", "REDIS_URL"} {
		_, err := Open(t.Context(), func(k string) string { return values[k] })
		if err == nil || !strings.Contains(err.Error(), key) || strings.Contains(err.Error(), "secret") {
			t.Fatalf("expected redacted error for %s: %v", key, err)
		}
		switch key {
		case "CORE_DATABASE_URL":
			values[key] = "postgres://forma_core@localhost/db"
			values["CORE_READONLY_DATABASE_URL"] = "postgres://admin:secret@localhost/db"
		case "CORE_READONLY_DATABASE_URL":
			values[key] = "postgres://forma_readonly@localhost/db"
			values["CORE_PREVIEW_DATABASE_URL"] = "postgres://forma_core:secret@localhost/db"
		case "CORE_PREVIEW_DATABASE_URL":
			values[key] = "postgres://forma_preview@localhost/forma_preview"
			values["REDIS_URL"] = "secret"
		}
	}
}

func TestReadiness(t *testing.T) {
	s := newServer(t.Context(), gateway.New(nil, gateway.Config{}), pb.UnimplementedRegistryServiceServer{}, pb.UnimplementedProposalServiceServer{}, pb.UnimplementedCrudServiceServer{}, pb.UnimplementedQueryServiceServer{}, pb.UnimplementedExportServiceServer{}, pb.UnimplementedAiSessionServiceServer{}, pb.UnimplementedModelServiceServer{}, pb.UnimplementedModelGatewayServiceServer{}, pb.UnimplementedAdminServiceServer{}, pb.UnimplementedCopilotThreadServiceServer{})
	checks := Checks{"postgres": func(context.Context) error { return nil }, "redis": func(context.Context) error { return errors.New("secret") }}
	for _, want := range []int{503, 200, 503} {
		s.publish(probe(t.Context(), checks))
		for path, code := range map[string]int{"/healthz": 200, "/readyz": want} {
			w := httptest.NewRecorder()
			s.http.Handler.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
			if w.Code != code || strings.Contains(w.Body.String(), "secret") {
				t.Fatal(w.Code, w.Body)
			}
		}
		result, err := s.health.Check(t.Context(), &healthpb.HealthCheckRequest{})
		if err != nil || (result.Status == healthpb.HealthCheckResponse_SERVING) != (want == 200) {
			t.Fatal(result, err)
		}
		checks["redis"] = checks["postgres"]
		if want == 200 {
			checks["postgres"] = func(context.Context) error { return errors.New("offline") }
		}
	}
}

func TestServeAndDrain(t *testing.T) {
	listen := func() net.Listener {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	httpLn, grpcLn := listen(), listen()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Serve(ctx, httpLn, grpcLn, Checks{"test": func(context.Context) error { return nil }}, gateway.New(nil, gateway.Config{}), pb.UnimplementedRegistryServiceServer{}, pb.UnimplementedProposalServiceServer{}, pb.UnimplementedCrudServiceServer{}, pb.UnimplementedQueryServiceServer{}, pb.UnimplementedExportServiceServer{}, pb.UnimplementedAiSessionServiceServer{}, pb.UnimplementedModelServiceServer{}, pb.UnimplementedModelGatewayServiceServer{}, pb.UnimplementedAdminServiceServer{}, pb.UnimplementedCopilotThreadServiceServer{})
	}()
	conn, err := grpc.NewClient(grpcLn.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	watch, err := healthpb.NewHealthClient(conn).Watch(t.Context(), &healthpb.HealthCheckRequest{})
	if err != nil {
		t.Fatal(err)
	}
	for {
		r, err := watch.Recv()
		if err != nil {
			t.Fatal(err)
		}
		if r.Status == healthpb.HealthCheckResponse_SERVING {
			break
		}
	}
	res, err := http.Get("http://" + httpLn.Addr().String() + "/readyz")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal(res.Status)
	}
	_, err = pb.NewAuthServiceClient(conn).Login(ctx, &pb.LoginRequest{})
	if status.Code(err) != codes.Unauthenticated {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("did not drain")
	}
}
