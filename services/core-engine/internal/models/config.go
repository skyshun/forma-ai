// Package models manages workspace model configurations and internal credential resolution.
package models

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/hex"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/jackc/pgx/v5/pgxpool"
)

const defaultEndpoints = "*"

type Server struct {
	pb.UnimplementedModelServiceServer
	db                   *pgxpool.Pool
	vault                cipher.AEAD
	allowed              map[string]bool
	allowAny             bool
	disableLegacyResolve bool
	swrrMu               sync.Mutex
	swrrWeights          map[string]int32
}

func isTruthy(raw string) bool {
	v := strings.TrimSpace(strings.ToLower(raw))
	return v == "1" || v == "true" || v == "yes"
}

// Missing or invalid secrets disable just this service. CRUD remains available.
func New(db *pgxpool.Pool, get func(string) string) *Server {
	s := &Server{
		db:                   db,
		allowed:              make(map[string]bool),
		disableLegacyResolve: isTruthy(get("CORE_DISABLE_LEGACY_MODEL_RESOLVE")),
	}
	endpoints := strings.TrimSpace(get("AI_MODEL_BASE_URLS"))
	if endpoints == "" {
		endpoints = defaultEndpoints
	}
	for _, raw := range strings.Split(endpoints, ",") {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "*" {
			s.allowAny = true
			continue
		}
		base := strings.TrimRight(trimmed, "/")
		if safeBase(base) {
			s.allowed[base] = true
		}
	}
	secret := get("CORE_MODEL_KEY")
	raw, err := hex.DecodeString(secret)
	if err != nil || len(raw) != 32 {
		return s
	}
	for _, name := range []string{"JWT_ED25519_SEED", "CORE_BFF_KEY", "CORE_AI_KEY", "CORE_AI_GATEWAY_KEY"} {
		if strings.EqualFold(get(name), secret) {
			return s
		}
	}
	block, err := aes.NewCipher(raw)
	if err == nil {
		s.vault, _ = cipher.NewGCMWithRandomNonce(block)
	}
	return s
}

var (
	uuid    = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
	visible = regexp.MustCompile("^[!-~]+$")
)

func safeBase(base string) bool {
	if len(base) > 512 || !visible.MatchString(base) || strings.ContainsAny(base, "?#%\\") {
		return false
	}
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.Contains(u.Path, "..") {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && u.Hostname() == "127.0.0.1" && u.Port() != "")
}

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

func isPublicHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") ||
		strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return false
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		addr = addr.Unmap()
		if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() ||
			addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() ||
			cgnatPrefix.Contains(addr) {
			return false
		}
		return true
	}
	return strings.Contains(h, ".")
}

func safePublicHTTPS(base string) bool {
	if !safeBase(base) {
		return false
	}
	u, err := url.Parse(base)
	if err != nil || u.Scheme != "https" {
		return false
	}
	return isPublicHost(u.Hostname())
}

func (s *Server) isAllowed(base string) bool {
	if s.allowed[base] {
		return true
	}
	return s.allowAny && safePublicHTTPS(base)
}

func (s *Server) valid(r *pb.SaveModelRequest, base string) bool {
	if r.Id == "" {
		if r.Version != 0 || r.ApiKey == "" {
			return false
		}
	} else if !uuid.MatchString(r.Id) || r.Version < 1 {
		return false
	}
	name := strings.TrimSpace(r.Name)
	return name != "" && utf8.RuneCountInString(name) <= 80 && strings.IndexFunc(name, unicode.IsControl) < 0 &&
		s.isAllowed(base) && len(r.ModelId) <= 128 && visible.MatchString(r.ModelId) &&
		r.TimeoutSeconds >= 1 && r.TimeoutSeconds <= 120 && r.MaxRetries >= 0 && r.MaxRetries <= 3 &&
		(r.ApiKey == "" || len(r.ApiKey) <= 512 && visible.MatchString(r.ApiKey))
}

func mask(key string) string {
	if len(key) < 9 {
		return "••••"
	}
	return "••••" + key[len(key)-4:]
}

// Bind the credential to its row and destination so a copied ciphertext cannot
// be used by another tenant or redirected to another allowlisted provider.
func aad(workspace, id, base string) []byte {
	return []byte("forma-model-v1\x00" + workspace + "\x00" + id + "\x00" + base)
}
