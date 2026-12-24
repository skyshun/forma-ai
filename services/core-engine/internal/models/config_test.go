package models

import (
	"bytes"
	"strings"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

func TestVaultBindingAndConfiguration(t *testing.T) {
	env := map[string]string{}
	server := func() *Server { return New(nil, func(k string) string { return env[k] }) }
	if server().vault != nil {
		t.Fatal("missing key accepted")
	}
	env["CORE_MODEL_KEY"] = strings.Repeat("8c", 32)
	env["CORE_AI_KEY"] = strings.ToUpper(env["CORE_MODEL_KEY"])
	if server().vault != nil {
		t.Fatal("reused service key accepted")
	}
	delete(env, "CORE_AI_KEY")
	s := server()
	if s.vault == nil {
		t.Fatal("vault disabled")
	}
	const key = "fixture-secret"
	binding := aad("workspace", "id", "https://example.test")
	enc := s.vault.Seal(nil, nil, []byte(key), binding)
	if bytes.Equal(enc, s.vault.Seal(nil, nil, []byte(key), binding)) {
		t.Fatal("nonce reused")
	}
	for _, wrong := range [][]byte{aad("other", "id", "https://example.test"), aad("workspace", "other", "https://example.test"), aad("workspace", "id", "https://other.test")} {
		if _, err := s.vault.Open(nil, nil, enc, wrong); err == nil {
			t.Fatal("credential substitution accepted")
		}
	}
	if mask(key) != "••••cret" || mask("test") != "••••" {
		t.Fatal("sensitive key mask")
	}
}

func TestAllowedEndpoints(t *testing.T) {
	env := map[string]string{"AI_MODEL_BASE_URLS": "https://example.test/v1/,http://127.0.0.1:9000/v1,http://example.test/v1,https://key@example.test/v1,https://example.test/v1?key=private"}
	s := New(nil, func(k string) string { return env[k] })
	if len(s.allowed) != 2 || !s.allowed["https://example.test/v1"] || !s.allowed["http://127.0.0.1:9000/v1"] {
		t.Fatal("unsafe endpoint settings")
	}
	r := &pb.SaveModelRequest{Name: "test", ModelId: "model", ApiKey: "secret", TimeoutSeconds: 10}
	for _, base := range []string{"https://example.test/v1/other", "https://other.test/v1", "https://example.test/v1?key=private", "https://api.openai.com/v1"} {
		if s.valid(r, base) {
			t.Fatal("endpoint not allowlisted")
		}
	}
	const base = "https://example.test/v1"
	if !s.valid(r, base) {
		t.Fatal("valid settings rejected")
	}
	r.ApiKey = ""
	if s.valid(r, base) {
		t.Fatal("missing credential accepted")
	}
	r.ApiKey = "test\nheader"
	if s.valid(r, base) {
		t.Fatal("invalid credential accepted")
	}
	r.ApiKey = "secret"
	r.MaxRetries = 4
	if s.valid(r, base) {
		t.Fatal("excessive retries accepted")
	}
}

func TestDynamicPublicHTTPSAndSSRFProtection(t *testing.T) {
	// Default (unset) or "*" enables dynamic public HTTPS platforms while strictly blocking SSRF.
	for _, envVal := range []string{"", "*"} {
		s := New(nil, func(k string) string {
			if k == "AI_MODEL_BASE_URLS" {
				return envVal
			}
			return ""
		})
		r := &pb.SaveModelRequest{Name: "Relay", ModelId: "gpt-6.3-astra", ApiKey: "fixture-key", TimeoutSeconds: 30}
		for _, okBase := range []string{
			"https://api.openai.com/v1",
			"https://generativelanguage.googleapis.com/v1beta/openai",
			"https://fast-jp.lai.vc/responses",
			"https://openrouter.ai/api/v1",
			"https://relay.example.com/v1/chat/completions",
		} {
			if !s.valid(r, okBase) {
				t.Errorf("env=%q: expected dynamic public HTTPS %q to be allowed", envVal, okBase)
			}
		}
		for _, blocked := range []string{
			"http://fast-jp.lai.vc/responses",
			"http://127.0.0.1:8080/v1",
			"https://127.0.0.1/v1",
			"https://localhost/v1",
			"https://service.internal/v1",
			"https://db.local/v1",
			"https://169.254.169.254/latest/meta-data",
			"https://10.0.0.5/v1",
			"https://192.168.1.10/v1",
			"https://172.16.0.1/v1",
			"https://100.64.0.1/v1",
			"https://[::1]/v1",
			"https://user:pass@fast-jp.lai.vc/responses",
			"https://fast-jp.lai.vc/responses?token=1",
		} {
			if s.valid(r, blocked) {
				t.Errorf("env=%q: expected unsafe endpoint %q to be blocked", envVal, blocked)
			}
		}
	}
}
