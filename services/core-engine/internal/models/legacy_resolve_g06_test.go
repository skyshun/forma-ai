package models

import (
	"context"
	"strings"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestM705G06ResolveModelRevocationAndDistinctGatewayKey(t *testing.T) {
	modelKey := strings.Repeat("aa", 32)
	baseEnv := map[string]string{
		"CORE_MODEL_KEY": modelKey,
	}

	// CORE_AI_GATEWAY_KEY colliding with CORE_MODEL_KEY must disable vault.
	dupEnv := map[string]string{
		"CORE_MODEL_KEY":      modelKey,
		"CORE_AI_GATEWAY_KEY": modelKey,
	}
	if srv := New(nil, func(k string) string { return dupEnv[k] }); srv.vault != nil {
		t.Fatal("duplicate CORE_AI_GATEWAY_KEY and CORE_MODEL_KEY must disable model vault")
	}

	// Distinct CORE_AI_GATEWAY_KEY keeps vault active.
	okEnv := map[string]string{
		"CORE_MODEL_KEY":      modelKey,
		"CORE_AI_GATEWAY_KEY": strings.Repeat("bb", 32),
	}
	if srv := New(nil, func(k string) string { return okEnv[k] }); srv.vault == nil {
		t.Fatal("distinct CORE_AI_GATEWAY_KEY should keep model vault active")
	}

	// When CORE_DISABLE_LEGACY_MODEL_RESOLVE=1, ResolveModel immediately returns PermissionDenied
	// before touching DB or vault decryption.
	baseEnv["CORE_DISABLE_LEGACY_MODEL_RESOLVE"] = "1"
	revoked := New(nil, func(k string) string { return baseEnv[k] })
	resp, err := revoked.ResolveModel(context.Background(), &pb.ResolveModelRequest{})
	if resp != nil || status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected nil resp and PermissionDenied when legacy resolve disabled, got resp=%v err=%v", resp, err)
	}

	// Missing CORE_MODEL_KEY returns ErrVaultUnavailable from ResolveForGateway cleanly.
	noVault := New(nil, func(string) string { return "" })
	if _, err := noVault.ResolveForGateway(context.Background(), gateway.Principal{WorkspaceID: "default"}, ""); err != ErrVaultUnavailable {
		t.Fatalf("expected ErrVaultUnavailable without vault/db, got %v", err)
	}
}
