package models

import (
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

func TestProviderOriginNormalization(t *testing.T) {
	cases := [][2]string{
		{"https://api.openai.com/v1", "https://api.openai.com"},
		{"https://API.OpenAI.com:443/v1/responses", "https://api.openai.com"},
		{"http://127.0.0.1:18081/v1", "http://127.0.0.1:18081"},
		{"http://127.0.0.1:18082/v1", "http://127.0.0.1:18082"},
		{"https://generativelanguage.googleapis.com/v1beta/openai", "https://generativelanguage.googleapis.com"},
	}
	for _, tc := range cases {
		if got := providerOrigin(tc[0]); got != tc[1] {
			t.Fatalf("providerOrigin(%q) = %q, want %q", tc[0], got, tc[1])
		}
	}
	if hasMultipleOrigins("https://api.openai.com/v1", "https://api.openai.com:443/v1/responses") {
		t.Fatal("same provider with different path/default port must not be treated as cross-provider")
	}
	if !hasMultipleOrigins("https://api.openai.com/v1", "https://generativelanguage.googleapis.com/v1beta/openai") {
		t.Fatal("different providers must trigger cross-provider detection")
	}
	if !hasMultipleOrigins("http://127.0.0.1:18081/v1", "http://127.0.0.1:18082/v1") {
		t.Fatal("different local stub ports must trigger cross-provider detection")
	}
}

func TestPickWeightedCandidateSmoothRatio(t *testing.T) {
	srv := &Server{}
	cands := []poolCandidate{
		{model: &pb.ModelConfig{Id: "model-a"}, weight: 70},
		{model: &pb.ModelConfig{Id: "model-b"}, weight: 30},
	}
	// First 10 calls must already be smoothly interleaved (7 / 3), not clumped!
	first10 := map[string]int{}
	for i := 0; i < 10; i++ {
		chosen := srv.pickWeightedCandidate("default", cands)
		first10[chosen.model.Id]++
	}
	if first10["model-a"] != 7 || first10["model-b"] != 3 {
		t.Fatalf("expected smooth 7/3 split in first 10 calls, got %v", first10)
	}
	// Remaining 90 calls complete 100 total -> exact 70/30.
	counts := map[string]int{"model-a": first10["model-a"], "model-b": first10["model-b"]}
	for i := 0; i < 90; i++ {
		chosen := srv.pickWeightedCandidate("default", cands)
		counts[chosen.model.Id]++
	}
	if counts["model-a"] != 70 || counts["model-b"] != 30 {
		t.Fatalf("expected exact 70/30 distribution over 100 calls, got %v", counts)
	}
}

func TestTaskSlotAndReferences(t *testing.T) {
	p := storedRoutingPolicy{
		mode:            routingModeTaskRole,
		routeModelID:    "r-id",
		generateModelID: "g-id",
	}
	if id, name := taskSlotAndName(p, pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE); id != "r-id" || name != "route" {
		t.Fatalf("unexpected route slot: %q %q", id, name)
	}
	if id, name := taskSlotAndName(p, pb.ModelTaskType_MODEL_TASK_TYPE_QUERY); id != "" || name != "query" {
		t.Fatalf("unexpected query slot: %q %q", id, name)
	}
	if !p.referencesModel("r-id") || !p.referencesModel("g-id") || p.referencesModel("other") {
		t.Fatal("unexpected referencesModel result")
	}
	p.mode = routingModeDefaultOnly
	if p.referencesModel("r-id") {
		t.Fatal("default_only policy must not report model references")
	}
}
