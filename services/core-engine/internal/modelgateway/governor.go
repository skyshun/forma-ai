package modelgateway

import (
	"context"
	"log/slog"
	"math/rand/v2"
	"strconv"
	"strings"
	"sync"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

const (
	// QuotaScopeSingleInstance documents that budgets apply per Core instance
	// until multi-replica distributed accounting is introduced in P2.
	QuotaScopeSingleInstance = "single_instance"

	LaneInteractive = "interactive"
	LaneProbe       = "probe"
)

// GovernorConfig configures single-instance concurrency, queues, RPM/TPM limits,
// circuit breaker thresholds, and backoff parameters.
type GovernorConfig struct {
	MaxInflightGlobal    int
	MaxQueueGlobal       int
	MaxInflightWorkspace int
	MaxQueueWorkspace    int
	MaxInflightUser      int
	MaxQueueUser         int
	MaxInflightModel     int
	MaxQueueModel        int
	MaxInflightProbe     int
	MaxQueueProbe        int

	RPMUser      int
	RPMWorkspace int
	RPMModel     int
	TPMUser      int
	TPMWorkspace int
	TPMModel     int

	CBFailureThreshold int
	CBCooldown         time.Duration

	RetryBase time.Duration
	RetryMax  time.Duration

	// M7-12 multi-replica quota coordination settings (default "local" / "local_fallback").
	QuotaMode      string
	QuotaKeyPrefix string
	RedisFailMode  string

	Now func() time.Time
}

// DefaultGovernorConfig returns conservative single-instance defaults sized to
// protect Core while supporting 100-concurrency distinct-user workloads.
func DefaultGovernorConfig() GovernorConfig {
	return GovernorConfig{
		MaxInflightGlobal:    128,
		MaxQueueGlobal:       256,
		MaxInflightWorkspace: 128,
		MaxQueueWorkspace:    256,
		MaxInflightUser:      16,
		MaxQueueUser:         32,
		MaxInflightModel:     128,
		MaxQueueModel:        256,
		MaxInflightProbe:     8,
		MaxQueueProbe:        16,

		RPMUser:      600,
		RPMWorkspace: 30000,
		RPMModel:     30000,
		TPMUser:      500000,
		TPMWorkspace: 20000000,
		TPMModel:     20000000,

		CBFailureThreshold: 5,
		CBCooldown:         15 * time.Second,

		RetryBase:      250 * time.Millisecond,
		RetryMax:       2 * time.Second,
		QuotaMode:      QuotaModeLocal,
		QuotaKeyPrefix: DefaultQuotaKeyPrefix,
		RedisFailMode:  RedisFailModeLocalFallback,
		Now:            time.Now,
	}
}

// LoadGovernorConfig loads GovernorConfig from environment variables, falling
// back to DefaultGovernorConfig for unset or invalid values.
func LoadGovernorConfig(get func(string) string) GovernorConfig {
	cfg := DefaultGovernorConfig()
	if get == nil {
		return cfg
	}
	readInt := func(key string, dst *int, minVal int) {
		raw := get(key)
		if raw == "" {
			return
		}
		if v, err := strconv.Atoi(raw); err == nil && v >= minVal {
			*dst = v
		}
	}
	readInt("CORE_MODEL_MAX_INFLIGHT_GLOBAL", &cfg.MaxInflightGlobal, 1)
	readInt("CORE_MODEL_MAX_QUEUE_GLOBAL", &cfg.MaxQueueGlobal, 0)
	readInt("CORE_MODEL_MAX_INFLIGHT_WORKSPACE", &cfg.MaxInflightWorkspace, 1)
	readInt("CORE_MODEL_MAX_QUEUE_WORKSPACE", &cfg.MaxQueueWorkspace, 0)
	readInt("CORE_MODEL_MAX_INFLIGHT_USER", &cfg.MaxInflightUser, 1)
	readInt("CORE_MODEL_MAX_QUEUE_USER", &cfg.MaxQueueUser, 0)
	readInt("CORE_MODEL_MAX_INFLIGHT_MODEL", &cfg.MaxInflightModel, 1)
	readInt("CORE_MODEL_MAX_QUEUE_MODEL", &cfg.MaxQueueModel, 0)
	readInt("CORE_MODEL_MAX_INFLIGHT_PROBE", &cfg.MaxInflightProbe, 1)
	readInt("CORE_MODEL_MAX_QUEUE_PROBE", &cfg.MaxQueueProbe, 0)
	readInt("CORE_MODEL_RPM_USER", &cfg.RPMUser, 0)
	readInt("CORE_MODEL_RPM_WORKSPACE", &cfg.RPMWorkspace, 0)
	readInt("CORE_MODEL_RPM_MODEL", &cfg.RPMModel, 0)
	readInt("CORE_MODEL_TPM_USER", &cfg.TPMUser, 0)
	readInt("CORE_MODEL_TPM_WORKSPACE", &cfg.TPMWorkspace, 0)
	readInt("CORE_MODEL_TPM_MODEL", &cfg.TPMModel, 0)
	readInt("CORE_MODEL_CB_FAILURE_THRESHOLD", &cfg.CBFailureThreshold, 1)
	var cooldownMs, retryBaseMs, retryMaxMs int
	readInt("CORE_MODEL_CB_COOLDOWN_MS", &cooldownMs, 100)
	if cooldownMs > 0 {
		cfg.CBCooldown = time.Duration(cooldownMs) * time.Millisecond
	}
	readInt("CORE_MODEL_RETRY_BASE_MS", &retryBaseMs, 10)
	if retryBaseMs > 0 {
		cfg.RetryBase = time.Duration(retryBaseMs) * time.Millisecond
	}
	readInt("CORE_MODEL_RETRY_MAX_MS", &retryMaxMs, 10)
	if retryMaxMs > 0 {
		cfg.RetryMax = time.Duration(retryMaxMs) * time.Millisecond
	}
	if mode := strings.ToLower(strings.TrimSpace(get("CORE_MODEL_QUOTA_MODE"))); mode == QuotaModeRedis || mode == QuotaModeLocal {
		cfg.QuotaMode = mode
	}
	if prefix := strings.TrimSpace(get("CORE_MODEL_QUOTA_KEY_PREFIX")); prefix != "" {
		cfg.QuotaKeyPrefix = prefix
	}
	if failMode := strings.ToLower(strings.TrimSpace(get("CORE_MODEL_QUOTA_REDIS_FAIL_MODE"))); failMode == RedisFailModeFailClosed || failMode == RedisFailModeLocalFallback {
		cfg.RedisFailMode = failMode
	}
	return cfg
}

// AcquireKey identifies the concurrency/rate dimensions for one model call.
type AcquireKey struct {
	Lane      string
	Workspace string
	User      string
	Model     string
}

type queueWaiter struct {
	key      AcquireKey
	ready    chan struct{}
	granted  bool
	canceled bool
}

type slidingWindow struct {
	sec    [60]int64
	counts [60]int64
}

func (w *slidingWindow) sum(nowSec int64) int64 {
	var total int64
	cutoff := nowSec - 60
	for i := 0; i < 60; i++ {
		if w.sec[i] > cutoff && w.sec[i] <= nowSec {
			total += w.counts[i]
		}
	}
	return total
}

func (w *slidingWindow) add(nowSec, delta int64) {
	if delta <= 0 {
		return
	}
	idx := int(nowSec % 60)
	if idx < 0 {
		idx += 60
	}
	if w.sec[idx] != nowSec {
		w.sec[idx] = nowSec
		w.counts[idx] = 0
	}
	w.counts[idx] += delta
}

func (w *slidingWindow) oldestAgeMs(nowSec int64) int32 {
	cutoff := nowSec - 60
	oldest := nowSec
	found := false
	for i := 0; i < 60; i++ {
		if w.sec[i] > cutoff && w.sec[i] <= nowSec && w.counts[i] > 0 {
			if !found || w.sec[i] < oldest {
				oldest = w.sec[i]
				found = true
			}
		}
	}
	if !found {
		return 1000
	}
	waitSec := (oldest + 60) - nowSec
	if waitSec < 1 {
		waitSec = 1
	}
	return int32(waitSec * 1000)
}

type circuitState int

const (
	circuitClosed circuitState = iota
	circuitOpen
	circuitHalfOpen
)

type circuitBreaker struct {
	state               circuitState
	consecutiveFailures int
	openUntil           time.Time
	halfOpenInFlight    bool
}

// GovernorStats exposes read-only single-instance saturation and usage metrics.
type GovernorStats struct {
	QuotaScope        string
	InflightGlobal    int
	InflightProbe     int
	QueuedInteractive int
	QueuedProbe       int
	Draining          bool

	TotalAcquired     int64
	QueueRejected     int64
	RateRejected      int64
	CircuitRejected   int64
	RetriesPerformed  int64
	KnownPromptTokens int64
	KnownOutputTokens int64
	KnownTotalTokens  int64
	UnknownUsageCalls int64
	RedisChecks       int64
	RedisFallbacks    int64
	RedisFailClosed   int64
}

// Governor enforces bounded concurrency, separate interactive/probe queues,
// RPM/TPM sliding-window quotas (local or distributed via Redis), per-model
// circuit breaking, usage accounting, and graceful shutdown draining.
type Governor struct {
	cfg   GovernorConfig
	store DistributedQuotaStore

	mu             sync.Mutex
	draining       bool
	drainedCh      chan struct{}
	inflightGlobal int
	inflightProbe  int
	inflightWS     map[string]int
	inflightUser   map[string]int
	inflightModel  map[string]int

	queuedGlobal int
	queuedProbe  int
	queuedWS     map[string]int
	queuedUser   map[string]int
	queuedModel  map[string]int
	waiters      []*queueWaiter

	rpmWS    map[string]*slidingWindow
	rpmUser  map[string]*slidingWindow
	rpmModel map[string]*slidingWindow
	tpmWS    map[string]*slidingWindow
	tpmUser  map[string]*slidingWindow
	tpmModel map[string]*slidingWindow

	circuits map[string]*circuitBreaker

	stats GovernorStats
}

// NewGovernor creates a single-instance Governor with the given config.
func NewGovernor(cfg GovernorConfig) *Governor {
	return NewGovernorWithStore(cfg, nil)
}

// NewGovernorWithStore creates a Governor backed by an optional distributed quota store (e.g. Redis).
func NewGovernorWithStore(cfg GovernorConfig, store DistributedQuotaStore) *Governor {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.MaxInflightGlobal <= 0 {
		cfg = DefaultGovernorConfig()
	}
	if cfg.RedisFailMode == "" {
		cfg.RedisFailMode = RedisFailModeLocalFallback
	}
	scope := QuotaScopeSingleInstance
	if store != nil {
		scope = QuotaScopeDistributedRedis
	}
	return &Governor{
		cfg:           cfg,
		store:         store,
		inflightWS:    map[string]int{},
		inflightUser:  map[string]int{},
		inflightModel: map[string]int{},
		queuedWS:      map[string]int{},
		queuedUser:    map[string]int{},
		queuedModel:   map[string]int{},
		rpmWS:         map[string]*slidingWindow{},
		rpmUser:       map[string]*slidingWindow{},
		rpmModel:      map[string]*slidingWindow{},
		tpmWS:         map[string]*slidingWindow{},
		tpmUser:       map[string]*slidingWindow{},
		tpmModel:      map[string]*slidingWindow{},
		circuits:      map[string]*circuitBreaker{},
		stats:         GovernorStats{QuotaScope: scope},
	}
}

func (g *Governor) now() time.Time {
	return g.cfg.Now()
}

func (g *Governor) hasCapacityLocked(k AcquireKey) bool {
	if k.Lane == LaneProbe {
		return g.inflightProbe < g.cfg.MaxInflightProbe
	}
	if g.inflightGlobal >= g.cfg.MaxInflightGlobal {
		return false
	}
	if k.Workspace != "" && g.inflightWS[k.Workspace] >= g.cfg.MaxInflightWorkspace {
		return false
	}
	if k.User != "" && g.inflightUser[k.User] >= g.cfg.MaxInflightUser {
		return false
	}
	if k.Model != "" && g.inflightModel[k.Model] >= g.cfg.MaxInflightModel {
		return false
	}
	return true
}

func (g *Governor) hasQueueSpaceLocked(k AcquireKey) bool {
	if k.Lane == LaneProbe {
		return g.queuedProbe < g.cfg.MaxQueueProbe
	}
	if g.queuedGlobal >= g.cfg.MaxQueueGlobal {
		return false
	}
	if k.Workspace != "" && g.queuedWS[k.Workspace] >= g.cfg.MaxQueueWorkspace {
		return false
	}
	if k.User != "" && g.queuedUser[k.User] >= g.cfg.MaxQueueUser {
		return false
	}
	if k.Model != "" && g.queuedModel[k.Model] >= g.cfg.MaxQueueModel {
		return false
	}
	return true
}

func (g *Governor) incInflightLocked(k AcquireKey) {
	if k.Lane == LaneProbe {
		g.inflightProbe++
	} else {
		g.inflightGlobal++
		if k.Workspace != "" {
			g.inflightWS[k.Workspace]++
		}
		if k.User != "" {
			g.inflightUser[k.User]++
		}
		if k.Model != "" {
			g.inflightModel[k.Model]++
		}
	}
	g.stats.TotalAcquired++
}

func (g *Governor) decInflightLocked(k AcquireKey) {
	if k.Lane == LaneProbe {
		if g.inflightProbe > 0 {
			g.inflightProbe--
		}
	} else {
		if g.inflightGlobal > 0 {
			g.inflightGlobal--
		}
		decMap(g.inflightWS, k.Workspace)
		decMap(g.inflightUser, k.User)
		decMap(g.inflightModel, k.Model)
	}
}

func (g *Governor) incQueuedLocked(k AcquireKey) {
	if k.Lane == LaneProbe {
		g.queuedProbe++
		return
	}
	g.queuedGlobal++
	if k.Workspace != "" {
		g.queuedWS[k.Workspace]++
	}
	if k.User != "" {
		g.queuedUser[k.User]++
	}
	if k.Model != "" {
		g.queuedModel[k.Model]++
	}
}

func (g *Governor) decQueuedLocked(k AcquireKey) {
	if k.Lane == LaneProbe {
		if g.queuedProbe > 0 {
			g.queuedProbe--
		}
		return
	}
	if g.queuedGlobal > 0 {
		g.queuedGlobal--
	}
	decMap(g.queuedWS, k.Workspace)
	decMap(g.queuedUser, k.User)
	decMap(g.queuedModel, k.Model)
}

func decMap(m map[string]int, key string) {
	if key == "" {
		return
	}
	if v := m[key]; v <= 1 {
		delete(m, key)
	} else {
		m[key] = v - 1
	}
}

// Acquire obtains a multi-dimension concurrency slot, waiting in bounded FIFO
// order if saturated and exiting immediately when ctx is canceled or times out.
func (g *Governor) Acquire(ctx context.Context, key AcquireKey) (release func(), queueWaitMs float64, errCode pb.ModelErrorCode) {
	if key.Lane == "" {
		key.Lane = LaneInteractive
	}
	started := g.now()

	g.mu.Lock()
	if g.draining {
		g.mu.Unlock()
		return nil, 0, pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE
	}
	if g.hasCapacityLocked(key) {
		g.incInflightLocked(key)
		g.mu.Unlock()
		return g.makeRelease(key), 0, pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED
	}
	if !g.hasQueueSpaceLocked(key) {
		g.stats.QueueRejected++
		g.mu.Unlock()
		return nil, 0, pb.ModelErrorCode_MODEL_ERROR_CODE_QUEUE_SATURATED
	}

	w := &queueWaiter{key: key, ready: make(chan struct{})}
	g.incQueuedLocked(key)
	g.waiters = append(g.waiters, w)
	g.mu.Unlock()

	select {
	case <-w.ready:
		g.mu.Lock()
		granted := w.granted
		g.mu.Unlock()
		if !granted {
			return nil, roundMs(g.now().Sub(started)), pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE
		}
		return g.makeRelease(key), roundMs(g.now().Sub(started)), pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED
	case <-ctx.Done():
		g.mu.Lock()
		if w.granted {
			// Slot was granted concurrently with ctx cancellation; release it cleanly.
			g.mu.Unlock()
			g.makeRelease(key)()
		} else {
			if !w.canceled {
				w.canceled = true
				g.decQueuedLocked(key)
				g.removeWaiterLocked(w)
			}
			g.mu.Unlock()
		}
		if ctx.Err() == context.DeadlineExceeded {
			return nil, roundMs(g.now().Sub(started)), pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT
		}
		return nil, roundMs(g.now().Sub(started)), pb.ModelErrorCode_MODEL_ERROR_CODE_CANCELLED
	}
}

func (g *Governor) makeRelease(key AcquireKey) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			g.decInflightLocked(key)
			g.dispatchWaitersLocked()
			if g.draining && g.inflightGlobal == 0 && g.inflightProbe == 0 && g.drainedCh != nil {
				close(g.drainedCh)
				g.drainedCh = nil
			}
			g.mu.Unlock()
		})
	}
}

func (g *Governor) removeWaiterLocked(target *queueWaiter) {
	for i, w := range g.waiters {
		if w == target {
			g.waiters = append(g.waiters[:i], g.waiters[i+1:]...)
			return
		}
	}
}

// dispatchWaitersLocked grants capacity in FIFO order to every eligible waiter
// so one saturated user never starves another user.
func (g *Governor) dispatchWaitersLocked() {
	if g.draining || len(g.waiters) == 0 {
		return
	}
	remaining := g.waiters[:0]
	for _, w := range g.waiters {
		if w.canceled {
			continue
		}
		if g.hasCapacityLocked(w.key) {
			g.decQueuedLocked(w.key)
			g.incInflightLocked(w.key)
			w.granted = true
			close(w.ready)
			continue
		}
		remaining = append(remaining, w)
	}
	g.waiters = remaining
}

// CheckAndReserveRate enforces 60s sliding-window RPM and TPM limits.
// When configured with a DistributedQuotaStore (Redis), limits are coordinated
// atomically across all replicas with configurable fallback or fail-closed policy.
func (g *Governor) CheckAndReserveRate(key AcquireKey, estimatedTokens int32) (pb.ModelErrorCode, int32) {
	if key.Lane == LaneProbe {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0
	}
	nowSec := g.now().Unix()
	if g.store != nil {
		code, retryAfterMs, err := g.store.CheckAndReserve(context.Background(), nowSec, key, g.cfg, estimatedTokens)
		if err == nil {
			g.mu.Lock()
			g.stats.RedisChecks++
			if code != pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED {
				g.stats.RateRejected++
			}
			g.mu.Unlock()
			return code, retryAfterMs
		}
		if g.cfg.RedisFailMode == RedisFailModeFailClosed {
			g.mu.Lock()
			g.stats.RedisFailClosed++
			g.stats.RateRejected++
			g.mu.Unlock()
			slog.Warn("m7_trace", "event", "core_model_quota_fail_closed", "service", "core", "reason", "redis_unavailable")
			return pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED, 1000
		}
		g.mu.Lock()
		g.stats.RedisFallbacks++
		g.mu.Unlock()
		slog.Warn("m7_trace", "event", "core_model_quota_fallback", "service", "core", "reason", "redis_unavailable")
	}
	g.mu.Lock()
	defer g.mu.Unlock()

	checkRPM := func(m map[string]*slidingWindow, k string, limit int) (bool, int32) {
		if limit <= 0 || k == "" {
			return true, 0
		}
		win := getWindow(m, k)
		if win.sum(nowSec) >= int64(limit) {
			return false, win.oldestAgeMs(nowSec)
		}
		return true, 0
	}
	checkTPM := func(m map[string]*slidingWindow, k string, limit int) (bool, int32) {
		if limit <= 0 || k == "" {
			return true, 0
		}
		win := getWindow(m, k)
		if win.sum(nowSec)+int64(max(estimatedTokens, 0)) > int64(limit) && win.sum(nowSec) > 0 {
			return false, win.oldestAgeMs(nowSec)
		}
		return true, 0
	}

	checks := []func() (bool, int32){
		func() (bool, int32) { return checkRPM(g.rpmUser, key.User, g.cfg.RPMUser) },
		func() (bool, int32) { return checkRPM(g.rpmWS, key.Workspace, g.cfg.RPMWorkspace) },
		func() (bool, int32) { return checkRPM(g.rpmModel, key.Model, g.cfg.RPMModel) },
		func() (bool, int32) { return checkTPM(g.tpmUser, key.User, g.cfg.TPMUser) },
		func() (bool, int32) { return checkTPM(g.tpmWS, key.Workspace, g.cfg.TPMWorkspace) },
		func() (bool, int32) { return checkTPM(g.tpmModel, key.Model, g.cfg.TPMModel) },
	}
	for _, fn := range checks {
		if ok, retryAfterMs := fn(); !ok {
			g.stats.RateRejected++
			return pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED, retryAfterMs
		}
	}

	// Reserve 1 request in each active RPM window.
	if key.User != "" && g.cfg.RPMUser > 0 {
		getWindow(g.rpmUser, key.User).add(nowSec, 1)
	}
	if key.Workspace != "" && g.cfg.RPMWorkspace > 0 {
		getWindow(g.rpmWS, key.Workspace).add(nowSec, 1)
	}
	if key.Model != "" && g.cfg.RPMModel > 0 {
		getWindow(g.rpmModel, key.Model).add(nowSec, 1)
	}
	return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0
}

func getWindow(m map[string]*slidingWindow, key string) *slidingWindow {
	w, ok := m[key]
	if !ok {
		w = &slidingWindow{}
		m[key] = w
	}
	return w
}

// RecordUsage accounts for actual provider tokens when KNOWN/PARTIAL, or
// increments UnknownUsageCalls when UNKNOWN (never treating unknown as 0 usage).
func (g *Governor) RecordUsage(key AcquireKey, usage *pb.ModelUsage) {
	u := NormalizeUsage(usage)
	g.mu.Lock()
	defer g.mu.Unlock()
	if u.Status == pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN {
		g.stats.UnknownUsageCalls++
		return
	}
	total := int64(u.TotalTokens)
	if total == 0 {
		total = int64(u.PromptTokens) + int64(u.CompletionTokens)
	}
	g.stats.KnownPromptTokens += int64(u.PromptTokens)
	g.stats.KnownOutputTokens += int64(u.CompletionTokens)
	g.stats.KnownTotalTokens += total
	if total <= 0 {
		return
	}
	nowSec := g.now().Unix()
	if key.User != "" && g.cfg.TPMUser > 0 {
		getWindow(g.tpmUser, key.User).add(nowSec, total)
	}
	if key.Workspace != "" && g.cfg.TPMWorkspace > 0 {
		getWindow(g.tpmWS, key.Workspace).add(nowSec, total)
	}
	if key.Model != "" && g.cfg.TPMModel > 0 {
		getWindow(g.tpmModel, key.Model).add(nowSec, total)
	}
	store := g.store
	cfg := g.cfg
	if store != nil {
		go func() {
			_ = store.RecordTokens(context.Background(), nowSec, key, cfg, total)
		}()
	}
}

// AllowCircuit checks the per-model circuit breaker and returns a finish hook
// that MUST be called with outcome (success, upstreamFault) once the request completes.
func (g *Governor) AllowCircuit(modelKey string) (finish func(success bool, upstreamFault bool), errCode pb.ModelErrorCode) {
	if modelKey == "" || g.cfg.CBFailureThreshold <= 0 {
		return func(bool, bool) {}, pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED
	}
	g.mu.Lock()
	cb, ok := g.circuits[modelKey]
	if !ok {
		cb = &circuitBreaker{state: circuitClosed}
		g.circuits[modelKey] = cb
	}
	now := g.now()
	isProbe := false
	switch cb.state {
	case circuitOpen:
		if now.Before(cb.openUntil) {
			g.stats.CircuitRejected++
			g.mu.Unlock()
			return nil, pb.ModelErrorCode_MODEL_ERROR_CODE_CIRCUIT_OPEN
		}
		cb.state = circuitHalfOpen
		cb.halfOpenInFlight = true
		isProbe = true
	case circuitHalfOpen:
		if cb.halfOpenInFlight {
			g.stats.CircuitRejected++
			g.mu.Unlock()
			return nil, pb.ModelErrorCode_MODEL_ERROR_CODE_CIRCUIT_OPEN
		}
		cb.halfOpenInFlight = true
		isProbe = true
	}
	g.mu.Unlock()

	var once sync.Once
	return func(success bool, upstreamFault bool) {
		once.Do(func() {
			g.mu.Lock()
			defer g.mu.Unlock()
			if isProbe {
				cb.halfOpenInFlight = false
			}
			if success {
				cb.state = circuitClosed
				cb.consecutiveFailures = 0
				return
			}
			if !upstreamFault {
				// User cancellation or auth error does not trip the circuit breaker.
				if isProbe && cb.state == circuitHalfOpen {
					// Return to half-open idle so another probe can run.
					return
				}
				return
			}
			cb.consecutiveFailures++
			if isProbe || cb.consecutiveFailures >= g.cfg.CBFailureThreshold {
				cb.state = circuitOpen
				cb.openUntil = g.now().Add(g.cfg.CBCooldown)
			}
		})
	}, pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED
}

// IsCircuitOpen reports whether modelKey's circuit breaker is currently actively open
// (within cooldown) or already running a half-open probe. Used strictly for pre-dispatch
// target selection within an admin-approved weighted pool (0 bytes sent).
func (g *Governor) IsCircuitOpen(modelKey string) bool {
	if g == nil || modelKey == "" || g.cfg.CBFailureThreshold <= 0 {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	cb, ok := g.circuits[modelKey]
	if !ok {
		return false
	}
	now := g.now()
	switch cb.state {
	case circuitOpen:
		return now.Before(cb.openUntil)
	case circuitHalfOpen:
		return cb.halfOpenInFlight
	default:
		return false
	}
}

// RecordRetry increments the gateway network retry counter.
func (g *Governor) RecordRetry() {
	g.mu.Lock()
	g.stats.RetriesPerformed++
	g.mu.Unlock()
}

// BackoffDuration computes jittered exponential backoff respecting Retry-After.
func (g *Governor) BackoffDuration(retryAttempt int, retryAfterMs int32) time.Duration {
	base := g.cfg.RetryBase
	if base <= 0 {
		base = 250 * time.Millisecond
	}
	maxDelay := g.cfg.RetryMax
	if maxDelay < base {
		maxDelay = base
	}
	delay := base
	for i := 0; i < retryAttempt; i++ {
		delay *= 2
		if delay >= maxDelay {
			delay = maxDelay
			break
		}
	}
	// Equal jitter: [delay/2, delay]
	half := delay / 2
	if half > 0 {
		delay = half + time.Duration(rand.Int64N(int64(half)+1))
	}
	if retryAfterMs > 0 {
		hint := time.Duration(retryAfterMs) * time.Millisecond
		if hint > delay {
			delay = hint
		}
	}
	return delay
}

// Shutdown stops admitting new work, wakes queued waiters with rejection, and
// waits for all in-flight calls to drain or until ctx expires.
func (g *Governor) Shutdown(ctx context.Context) error {
	g.mu.Lock()
	g.draining = true
	for _, w := range g.waiters {
		if !w.canceled {
			w.canceled = true
			g.decQueuedLocked(w.key)
			close(w.ready)
		}
	}
	g.waiters = nil
	if g.inflightGlobal == 0 && g.inflightProbe == 0 {
		g.mu.Unlock()
		return nil
	}
	ch := make(chan struct{})
	g.drainedCh = ch
	g.mu.Unlock()

	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Stats returns a point-in-time snapshot of single-instance quotas & usage.
func (g *Governor) Stats() GovernorStats {
	g.mu.Lock()
	defer g.mu.Unlock()
	s := g.stats
	s.InflightGlobal = g.inflightGlobal
	s.InflightProbe = g.inflightProbe
	s.QueuedInteractive = g.queuedGlobal
	s.QueuedProbe = g.queuedProbe
	s.Draining = g.draining
	return s
}

func estimateRequestTokens(messages []*pb.ModelMessage, maxOutput int32) int32 {
	var chars int
	for _, m := range messages {
		if m != nil {
			chars += len(m.Content)
		}
	}
	inEst := int32(chars/4) + 16
	outEst := effectiveMaxTokens(maxOutput, 512)
	if outEst > 2048 {
		outEst = 2048
	}
	return inEst + outEst
}
