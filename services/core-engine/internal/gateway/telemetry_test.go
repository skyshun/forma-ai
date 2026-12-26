package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func TestUnaryEmitsSanitizedM7Trace(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prev)

	srv := New(nil, Config{services: map[string]string{
		"bff": strings.Repeat("a", 64),
		"ai":  strings.Repeat("b", 64),
	}})

	secretKey := strings.Repeat("9", 64)
	secretBearer := "Bearer eyJhbGciOiJFZERTQSJ9.super-secret-jwt-payload.sig"
	md := metadata.Pairs(
		"x-forma-service", "ai",
		"x-forma-service-key", secretKey,
		"authorization", secretBearer,
		"x-request-id", "m7trace-core-001",
	)
	ctx := metadata.NewIncomingContext(context.Background(), md)

	_, err := srv.Unary(ctx, struct{}{}, &grpc.UnaryServerInfo{FullMethod: "/forma.v1.ModelService/ResolveModel"}, func(context.Context, any) (any, error) {
		return nil, nil
	})
	if status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected Unauthenticated, got %v", err)
	}

	raw := buf.String()
	if strings.Contains(raw, secretKey) || strings.Contains(raw, "super-secret-jwt-payload") || strings.Contains(raw, "Bearer ") {
		t.Fatalf("sensitive credential leaked into core trace log: %s", raw)
	}

	var found map[string]any
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		var rec map[string]any
		if json.Unmarshal([]byte(line), &rec) == nil && rec["msg"] == "m7_trace" && rec["event"] == "core_rpc" {
			found = rec
		}
	}
	if found == nil {
		t.Fatalf("expected m7_trace core_rpc event in logs, got: %s", raw)
	}
	if found["request_id"] != "m7trace-core-001" {
		t.Fatalf("expected request_id m7trace-core-001, got %v", found["request_id"])
	}
	if found["method"] != "/forma.v1.ModelService/ResolveModel" {
		t.Fatalf("unexpected method: %v", found["method"])
	}
	if found["grpc_code"] != "Unauthenticated" {
		t.Fatalf("unexpected grpc_code: %v", found["grpc_code"])
	}
	if _, ok := found["elapsed_ms"].(float64); !ok {
		t.Fatalf("expected numeric elapsed_ms, got %T (%v)", found["elapsed_ms"], found["elapsed_ms"])
	}
}
