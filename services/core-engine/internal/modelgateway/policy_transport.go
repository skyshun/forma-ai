package modelgateway

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"
)

var (
	cgnatPrefix     = netip.MustParsePrefix("100.64.0.0/10")
	fakeIPTunPrefix = netip.MustParsePrefix("198.18.0.0/15")

	errRedirectBlocked  = errors.New("outbound redirects are forbidden")
	errForbiddenAddress = errors.New("resolved IP address violates outbound network policy")
	errUnsafeEndpoint   = errors.New("model endpoint URL violates outbound policy")
)

// TransportManager owns shared, persistent, cookie-free HTTP clients for
// outbound model calls. Credentials are never stored on the client or transport;
// each request attaches its own Authorization header.
type TransportManager struct {
	publicTransport   *http.Transport
	explicitTransport *http.Transport
	publicClient      *http.Client
	explicitClient    *http.Client
	resolver          *net.Resolver
}

// NewTransportManager constructs shared keep-alive transports with strict
// SSRF/DNS-rebinding, no-redirect, no-proxy, and no-cookie enforcement.
func NewTransportManager() *TransportManager {
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	res := net.DefaultResolver

	safePublicDial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, errForbiddenAddress
		}
		if ip, err := netip.ParseAddr(host); err == nil {
			if !isPublicAddr(ip, false) {
				return nil, errForbiddenAddress
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		if !isPublicHostname(host) {
			return nil, errForbiddenAddress
		}
		addrs, err := res.LookupIPAddr(ctx, host)
		if err != nil {
			return nil, err
		}
		if len(addrs) == 0 {
			return nil, errForbiddenAddress
		}
		// Validate EVERY resolved IP before dialing to defeat DNS rebinding / split responses.
		verified := make([]netip.Addr, 0, len(addrs))
		for _, a := range addrs {
			ip, ok := netip.AddrFromSlice(a.IP)
			if !ok || !isPublicAddr(ip, true) {
				return nil, errForbiddenAddress
			}
			verified = append(verified, ip.Unmap())
		}
		var lastErr error
		for _, ip := range verified {
			conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if err == nil {
				return conn, nil
			}
			lastErr = err
		}
		if lastErr == nil {
			lastErr = errForbiddenAddress
		}
		return nil, lastErr
	}

	makeTransport := func(dialFn func(context.Context, string, string) (net.Conn, error)) *http.Transport {
		return &http.Transport{
			Proxy:                 nil, // Never honor unverified proxy environment variables.
			DialContext:           dialFn,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          256,
			MaxIdleConnsPerHost:   128,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS12,
			},
		}
	}

	noRedirect := func(*http.Request, []*http.Request) error {
		return errRedirectBlocked
	}

	pubTr := makeTransport(safePublicDial)
	expTr := makeTransport(dialer.DialContext)

	return &TransportManager{
		publicTransport:   pubTr,
		explicitTransport: expTr,
		publicClient: &http.Client{
			Transport:     pubTr,
			CheckRedirect: noRedirect,
			Jar:           nil, // Cookie isolation across workspaces/accounts.
		},
		explicitClient: &http.Client{
			Transport:     expTr,
			CheckRedirect: noRedirect,
			Jar:           nil,
		},
		resolver: res,
	}
}

// ClientFor returns the shared HTTP client matching the target endpoint trust class.
func (m *TransportManager) ClientFor(explicitAllowed bool) *http.Client {
	if explicitAllowed {
		return m.explicitClient
	}
	return m.publicClient
}

// Close releases all idle connections cleanly on shutdown.
func (m *TransportManager) Close() {
	if m == nil {
		return
	}
	if m.publicTransport != nil {
		m.publicTransport.CloseIdleConnections()
	}
	if m.explicitTransport != nil {
		m.explicitTransport.CloseIdleConnections()
	}
}

func isPublicAddr(addr netip.Addr, allowTunFakeIP bool) bool {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return false
	}
	if fakeIPTunPrefix.Contains(addr) {
		return allowTunFakeIP
	}
	if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() ||
		cgnatPrefix.Contains(addr) {
		return false
	}
	return true
}

func isPublicHostname(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") ||
		strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return false
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		return isPublicAddr(ip, false)
	}
	return strings.Contains(h, ".")
}

// ValidateOutboundEndpoint checks URL syntax and scheme/host safety before dialing.
func ValidateOutboundEndpoint(rawBase string, explicitAllowed bool) (*url.URL, error) {
	base := strings.TrimRight(strings.TrimSpace(rawBase), "/")
	if base == "" || len(base) > 512 || strings.ContainsAny(base, "?#%\\") {
		return nil, errUnsafeEndpoint
	}
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.Contains(u.Path, "..") {
		return nil, errUnsafeEndpoint
	}
	if explicitAllowed {
		if u.Scheme == "https" || (u.Scheme == "http" && u.Hostname() == "127.0.0.1" && u.Port() != "") {
			return u, nil
		}
		return nil, errUnsafeEndpoint
	}
	if u.Scheme != "https" || !isPublicHostname(u.Hostname()) {
		return nil, errUnsafeEndpoint
	}
	return u, nil
}

// AttemptTrace captures per-HTTP-attempt connection and first-byte timings.
type AttemptTrace struct {
	mu           sync.Mutex
	started      time.Time
	dnsStart     time.Time
	connectStart time.Time
	tlsStart     time.Time

	DNSMs        float64
	ConnectMs    float64
	TLSMs        float64
	TTFBMs       float64
	ReusedConn   bool
}

func newAttemptTrace(ctx context.Context) (context.Context, *AttemptTrace) {
	tr := &AttemptTrace{started: time.Now()}
	ct := &httptrace.ClientTrace{
		DNSStart: func(httptrace.DNSStartInfo) {
			tr.mu.Lock()
			tr.dnsStart = time.Now()
			tr.mu.Unlock()
		},
		DNSDone: func(httptrace.DNSDoneInfo) {
			tr.mu.Lock()
			if !tr.dnsStart.IsZero() {
				tr.DNSMs += roundMs(time.Since(tr.dnsStart))
			}
			tr.mu.Unlock()
		},
		ConnectStart: func(_, _ string) {
			tr.mu.Lock()
			tr.connectStart = time.Now()
			tr.mu.Unlock()
		},
		ConnectDone: func(_, _ string, _ error) {
			tr.mu.Lock()
			if !tr.connectStart.IsZero() {
				tr.ConnectMs += roundMs(time.Since(tr.connectStart))
			}
			tr.mu.Unlock()
		},
		TLSHandshakeStart: func() {
			tr.mu.Lock()
			tr.tlsStart = time.Now()
			tr.mu.Unlock()
		},
		TLSHandshakeDone: func(tls.ConnectionState, error) {
			tr.mu.Lock()
			if !tr.tlsStart.IsZero() {
				tr.TLSMs += roundMs(time.Since(tr.tlsStart))
			}
			tr.mu.Unlock()
		},
		GotConn: func(info httptrace.GotConnInfo) {
			tr.mu.Lock()
			tr.ReusedConn = info.Reused
			tr.mu.Unlock()
		},
		GotFirstResponseByte: func() {
			tr.mu.Lock()
			if tr.TTFBMs == 0 {
				tr.TTFBMs = roundMs(time.Since(tr.started))
			}
			tr.mu.Unlock()
		},
	}
	return httptrace.WithClientTrace(ctx, ct), tr
}

func isRedirectOrPolicyError(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, errRedirectBlocked) || errors.Is(err, errForbiddenAddress) || errors.Is(err, errUnsafeEndpoint)
}

func sanitizeTransportErrName(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline_exceeded"
	case errors.Is(err, errRedirectBlocked):
		return "redirect_blocked"
	case errors.Is(err, errForbiddenAddress):
		return "forbidden_address"
	default:
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			return "network_timeout"
		}
		return fmt.Sprintf("%T", err)
	}
}
