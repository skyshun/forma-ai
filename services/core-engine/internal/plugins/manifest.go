package plugins

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
)

var (
	pluginKeyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,62}$`)
	semverPattern    = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
	configKeyPattern = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,63}$`)
	secretRefPattern = regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,63}$`)
	hostnamePattern  = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
)

type ConfigFieldSpec struct {
	Type      string   `json:"type"`
	Required  bool     `json:"required,omitempty"`
	MinLength *int     `json:"minLength,omitempty"`
	MaxLength *int     `json:"maxLength,omitempty"`
	Min       *float64 `json:"min,omitempty"`
	Max       *float64 `json:"max,omitempty"`
	SecretRef bool     `json:"secretRef,omitempty"`
}

type Manifest struct {
	SchemaVersion string                     `json:"schemaVersion"`
	PluginKey     string                     `json:"pluginKey"`
	Version       string                     `json:"version"`
	Kind          string                     `json:"kind"` // worker | webhook
	DisplayName   string                     `json:"displayName"`
	Description   string                     `json:"description,omitempty"`
	EntryPoint    string                     `json:"entryPoint"`
	Capabilities  []string                   `json:"capabilities"`
	TimeoutMs     int                        `json:"timeoutMs"`
	MaxMemoryMb   int                        `json:"maxMemoryMb,omitempty"`
	ConfigSchema  map[string]ConfigFieldSpec `json:"configSchema"`
	AllowedHosts  []string                   `json:"allowedHosts,omitempty"`
}

func ValidateManifest(m Manifest) error {
	if m.SchemaVersion != "1.0" {
		return fmt.Errorf("schemaVersion must be 1.0")
	}
	if !pluginKeyPattern.MatchString(m.PluginKey) {
		return fmt.Errorf("invalid pluginKey %q", m.PluginKey)
	}
	if !semverPattern.MatchString(m.Version) {
		return fmt.Errorf("version must be exact semver")
	}
	if m.Kind != "worker" && m.Kind != "webhook" {
		return fmt.Errorf("unsupported plugin kind %q", m.Kind)
	}
	if strings.TrimSpace(m.DisplayName) == "" || len(m.DisplayName) > 80 {
		return fmt.Errorf("displayName must be 1..80 chars")
	}
	if m.EntryPoint == "" || len(m.EntryPoint) > 128 ||
		strings.Contains(m.EntryPoint, "..") ||
		strings.HasPrefix(m.EntryPoint, "/") ||
		strings.HasPrefix(m.EntryPoint, `\`) ||
		strings.Contains(m.EntryPoint, ":") {
		return fmt.Errorf("unsafe entryPoint %q", m.EntryPoint)
	}
	if len(m.Capabilities) == 0 {
		return fmt.Errorf("capabilities must be non-empty")
	}
	seenCap := make(map[string]bool, len(m.Capabilities))
	for _, cap := range m.Capabilities {
		if cap != "read_records" && cap != "emit_webhook" && cap != "notify" {
			return fmt.Errorf("unsupported capability %q", cap)
		}
		if seenCap[cap] {
			return fmt.Errorf("duplicate capability %q", cap)
		}
		seenCap[cap] = true
	}
	if m.TimeoutMs < 100 || m.TimeoutMs > 15000 {
		return fmt.Errorf("timeoutMs must be between 100 and 15000")
	}
	if m.MaxMemoryMb != 0 && (m.MaxMemoryMb < 32 || m.MaxMemoryMb > 256) {
		return fmt.Errorf("maxMemoryMb must be between 32 and 256")
	}
	for key, spec := range m.ConfigSchema {
		if !configKeyPattern.MatchString(key) {
			return fmt.Errorf("invalid configSchema key %q", key)
		}
		if spec.Type != "string" && spec.Type != "number" && spec.Type != "boolean" {
			return fmt.Errorf("invalid configSchema type for %s", key)
		}
		if spec.SecretRef && spec.Type != "string" {
			return fmt.Errorf("secretRef field %s must be string", key)
		}
	}
	for _, host := range m.AllowedHosts {
		h := strings.ToLower(strings.TrimSpace(host))
		if len(h) > 253 || !hostnamePattern.MatchString(h) || h == "localhost" || strings.HasSuffix(h, ".local") {
			return fmt.Errorf("invalid allowedHost %q", host)
		}
	}
	if m.Kind == "webhook" && !pluginKeyPattern.MatchString(m.EntryPoint) {
		return fmt.Errorf("webhook entryPoint must be a valid endpointRef")
	}
	return nil
}

func (m Manifest) HasCapability(cap string) bool {
	return slices.Contains(m.Capabilities, cap)
}

func ValidateConfig(m Manifest, cfg map[string]any) error {
	if cfg == nil {
		cfg = map[string]any{}
	}
	for key := range cfg {
		if _, ok := m.ConfigSchema[key]; !ok {
			return fmt.Errorf("unknown config key %q", key)
		}
	}
	for key, spec := range m.ConfigSchema {
		val, present := cfg[key]
		if !present || val == nil {
			if spec.Required {
				return fmt.Errorf("missing required config key %q", key)
			}
			continue
		}
		switch spec.Type {
		case "string":
			s, ok := val.(string)
			if !ok {
				return fmt.Errorf("config.%s must be string", key)
			}
			if spec.MinLength != nil && len(s) < *spec.MinLength {
				return fmt.Errorf("config.%s shorter than minLength", key)
			}
			if spec.MaxLength != nil && len(s) > *spec.MaxLength {
				return fmt.Errorf("config.%s exceeds maxLength", key)
			}
			if spec.SecretRef && !secretRefPattern.MatchString(s) {
				return fmt.Errorf("config.%s must be a secret reference key (e.g. CRM_SYNC_TOKEN), never an inline credential", key)
			}
		case "number":
			n, ok := toFloat(val)
			if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
				return fmt.Errorf("config.%s must be number", key)
			}
			if spec.Min != nil && n < *spec.Min {
				return fmt.Errorf("config.%s below min", key)
			}
			if spec.Max != nil && n > *spec.Max {
				return fmt.Errorf("config.%s above max", key)
			}
		case "boolean":
			if _, ok := val.(bool); !ok {
				return fmt.Errorf("config.%s must be boolean", key)
			}
		}
	}
	return nil
}

func toFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

// CanonicalDigest produces a deterministic SHA-256 hex digest of the manifest.
// Go's encoding/json sorts map keys deterministically.
func CanonicalDigest(m Manifest) (string, error) {
	raw, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	var generic any
	if err := json.Unmarshal(raw, &generic); err != nil {
		return "", err
	}
	canonical, err := json.Marshal(generic)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:]), nil
}
