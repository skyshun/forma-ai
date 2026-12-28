package gateway

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const workspace = "default"
const (
	bff       = "bff"
	ai        = "ai"
	aiGateway = "ai_gateway"
)

func isAIService(name string) bool {
	return name == ai || name == aiGateway
}

type Config struct {
	issuer                string
	ttl                   time.Duration
	key                   ed25519.PrivateKey
	services              map[string]string
	legacyResolveDisabled bool
}

func isTruthyEnv(raw string) bool {
	v := strings.TrimSpace(strings.ToLower(raw))
	return v == "1" || v == "true" || v == "yes"
}

// The BFF and AI receive separate service keys. Neither receives the JWT seed.
// CORE_AI_GATEWAY_KEY isolates Go-path orchestrators from legacy ResolveModel credential access.
func LoadConfig(get func(string) string) (Config, error) {
	cfg := Config{
		issuer:                get("JWT_ISSUER"),
		ttl:                   15 * time.Minute,
		services:              map[string]string{},
		legacyResolveDisabled: isTruthyEnv(get("CORE_DISABLE_LEGACY_MODEL_RESOLVE")),
	}
	if cfg.issuer == "" {
		cfg.issuer = "forma-core"
	}
	if raw := get("JWT_ACCESS_TTL_SECONDS"); raw != "" {
		seconds, err := strconv.Atoi(raw)
		if err != nil || seconds < 1 || seconds > 3600 {
			return Config{}, errors.New("JWT_ACCESS_TTL_SECONDS must be 1..3600")
		}
		cfg.ttl = time.Duration(seconds) * time.Second
	}
	seen := map[string]bool{}
	for _, name := range []string{"JWT_ED25519_SEED", "CORE_BFF_KEY", "CORE_AI_KEY", "CORE_AI_GATEWAY_KEY"} {
		v := get(name)
		if (name == "CORE_AI_KEY" || name == "CORE_AI_GATEWAY_KEY") && v == "" {
			continue
		}
		raw, err := hex.DecodeString(v)
		if err != nil || len(raw) != 32 || seen[string(raw)] {
			return Config{}, fmt.Errorf("%s must be a distinct 32-byte hex key", name)
		}
		seen[string(raw)] = true
		switch name {
		case "JWT_ED25519_SEED":
			cfg.key = ed25519.NewKeyFromSeed(raw)
		case "CORE_BFF_KEY":
			cfg.services[bff] = v
		case "CORE_AI_KEY":
			cfg.services[ai] = v
		case "CORE_AI_GATEWAY_KEY":
			cfg.services[aiGateway] = v
		}
	}
	if !cfg.hasAIService() {
		return Config{}, errors.New("at least one of CORE_AI_KEY or CORE_AI_GATEWAY_KEY must be set")
	}
	if cfg.legacyResolveDisabled && cfg.services[aiGateway] == "" {
		return Config{}, errors.New("CORE_AI_GATEWAY_KEY must be set when CORE_DISABLE_LEGACY_MODEL_RESOLVE=1")
	}
	return cfg, nil
}

func (cfg Config) hasAIService() bool {
	return cfg.services[ai] != "" || cfg.services[aiGateway] != ""
}

func (cfg Config) authenticatedService(name, key string) bool {
	expected, ok := cfg.services[name]
	return ok && subtle.ConstantTimeCompare([]byte(expected), []byte(key)) == 1
}

type ExportBinding struct {
	Resource string
	ActionID string
	Revision int32
	Filter   string
}

type claims struct {
	jwt.RegisteredClaims
	Workspace string `json:"workspace"`
	Version   int64  `json:"ver"`
	Scope     string `json:"scope"`
	Resource  string `json:"res,omitempty"`
	ActionID  string `json:"act,omitempty"`
	Revision  int32  `json:"rev,omitempty"`
	Filter    string `json:"flt,omitempty"`
}

func (cfg Config) issue(id string, version int64, service, scope string, expiry time.Time) (string, error) {
	return cfg.issueBound(id, version, service, scope, expiry, nil)
}

func (cfg Config) issueBound(id string, version int64, service, scope string, expiry time.Time, bind *ExportBinding) (string, error) {
	c := claims{RegisteredClaims: jwt.RegisteredClaims{
		Issuer: cfg.issuer, Subject: id, Audience: jwt.ClaimStrings{"forma-core/" + service},
		IssuedAt: jwt.NewNumericDate(time.Now()), ExpiresAt: jwt.NewNumericDate(expiry), ID: rand.Text(),
	}, Workspace: workspace, Version: version, Scope: scope}
	if bind != nil {
		c.Resource = bind.Resource
		c.ActionID = bind.ActionID
		c.Revision = bind.Revision
		c.Filter = bind.Filter
	}
	return jwt.NewWithClaims(jwt.SigningMethodEdDSA, c).SignedString(cfg.key)
}

func (cfg Config) verify(raw, service string) (*claims, error) {
	if len(raw) == 0 || len(raw) > 4096 {
		return nil, unauthenticated
	}
	audienceService := service
	if service == aiGateway {
		audienceService = ai
	}
	c := new(claims)
	token, err := jwt.ParseWithClaims(raw, c, func(*jwt.Token) (any, error) { return cfg.key.Public(), nil },
		jwt.WithIssuer(cfg.issuer), jwt.WithAudience("forma-core/"+audienceService), jwt.WithValidMethods([]string{"EdDSA"}),
		jwt.WithExpirationRequired(), jwt.WithIssuedAt(), jwt.WithStrictDecoding())
	if err != nil || !token.Valid || c.Subject == "" || c.Version < 1 || c.Workspace != workspace || c.IssuedAt == nil || len(c.Audience) != 1 {
		return nil, unauthenticated
	}
	if isAIService(service) && c.Scope == "export" {
		if !validResource(c.Resource) || !actionIDPattern.MatchString(c.ActionID) || c.Revision < 1 || !sha256Pattern.MatchString(c.Filter) {
			return nil, unauthenticated
		}
		return c, nil
	}
	if c.Resource != "" || c.ActionID != "" || c.Revision != 0 || c.Filter != "" {
		return nil, unauthenticated
	}
	if (service == bff && c.Scope == "human") || (isAIService(service) && validDelegation(c.Scope)) {
		return c, nil
	}
	return nil, unauthenticated
}
