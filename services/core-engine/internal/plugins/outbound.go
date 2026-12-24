package plugins

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"
)

const maxWebhookResponseBytes = 64 * 1024

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

// OutboundPolicy governs webhook destination validation and dial-time SSRF protection.
type OutboundPolicy struct {
	// AllowLoopbackForTest should NEVER be enabled in production.
	// It exists exclusively for isolated httptest.NewServer unit/integration verification.
	AllowLoopbackForTest bool
}

// ValidateWebhookURL checks scheme, userinfo, fragment, literal IPs, and optional host allowlist.
func (p OutboundPolicy) ValidateWebhookURL(rawURL string, allowedHosts []string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("invalid webhook URL")
	}
	if u.User != nil || u.Fragment != "" {
		return nil, fmt.Errorf("webhook URL must not contain credentials or fragment")
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return nil, fmt.Errorf("webhook URL missing host")
	}
	if p.AllowLoopbackForTest && (host == "127.0.0.1" || host == "::1") && (u.Scheme == "http" || u.Scheme == "https") {
		return u, nil
	}
	if u.Scheme != "https" {
		return nil, fmt.Errorf("webhook URL must use https")
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if isBlockedIP(ip) {
			return nil, fmt.Errorf("webhook target IP is blocked")
		}
		return nil, fmt.Errorf("webhook URL must use a hostname, not a raw IP")
	}
	if host == "localhost" || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return nil, fmt.Errorf("webhook target host is blocked")
	}
	if len(allowedHosts) > 0 {
		matched := false
		for _, allowed := range allowedHosts {
			if strings.EqualFold(host, allowed) {
				matched = true
				break
			}
		}
		if !matched {
			return nil, fmt.Errorf("webhook host %q is not in manifest allowedHosts", host)
		}
	}
	return u, nil
}

func isBlockedIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsValid() ||
		addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() {
		return true
	}
	if addr.Is4() && cgnatPrefix.Contains(addr) {
		return true
	}
	return false
}

// guardedClient builds an HTTP client that resolves DNS at dial time and blocks
// private/loopback/link-local/metadata IPs (defending against DNS rebinding SSRF)
// and refuses HTTP redirects.
func (p OutboundPolicy) guardedClient(timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: timeout}
	transport := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("failed to resolve webhook host")
			}
			for _, ip := range ips {
				if isBlockedIP(ip) {
					if p.AllowLoopbackForTest && ip.Unmap().IsLoopback() {
						continue
					}
					return nil, fmt.Errorf("blocked outbound IP %s", ip.String())
				}
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].String(), port))
		},
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("webhook redirects are forbidden")
		},
	}
}

type WebhookResponse struct {
	StatusCode int
	Body       string
}

func (p OutboundPolicy) DispatchWebhook(
	ctx context.Context,
	targetURL string,
	allowedHosts []string,
	secret string,
	payload []byte,
	timeout time.Duration,
	requestID string,
) (WebhookResponse, error) {
	if _, err := p.ValidateWebhookURL(targetURL, allowedHosts); err != nil {
		return WebhookResponse{}, err
	}
	if timeout <= 0 || timeout > 15*time.Second {
		timeout = 5 * time.Second
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(rctx, http.MethodPost, targetURL, bytes.NewReader(payload))
	if err != nil {
		return WebhookResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Forma-Plugin-Gateway/1.0")
	if requestID != "" {
		req.Header.Set("X-Forma-Request-Id", requestID)
	}
	if secret != "" {
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write(payload)
		req.Header.Set("X-Forma-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	}

	client := p.guardedClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		return WebhookResponse{}, err
	}
	defer resp.Body.Close()

	limited, err := io.ReadAll(io.LimitReader(resp.Body, maxWebhookResponseBytes))
	if err != nil {
		return WebhookResponse{}, err
	}
	if !slices.Contains([]int{http.StatusOK, http.StatusCreated, http.StatusAccepted, http.StatusNoContent}, resp.StatusCode) {
		return WebhookResponse{StatusCode: resp.StatusCode, Body: string(limited)},
			fmt.Errorf("webhook returned HTTP %d", resp.StatusCode)
	}
	return WebhookResponse{StatusCode: resp.StatusCode, Body: string(limited)}, nil
}
