package modelgateway

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

type fakeDistributedStore struct {
	mu      sync.Mutex
	fail    bool
	rpm     map[string]int
	tpm     map[string]int64
	calls   int
	recToks int64
}

func (f *fakeDistributedStore) CheckAndReserve(_ context.Context, _ int64, key AcquireKey, cfg GovernorConfig, estTokens int32) (pb.ModelErrorCode, int32, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.fail {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0, errors.New("redis down")
	}
	if f.rpm == nil {
		f.rpm = map[string]int{}
		f.tpm = map[string]int64{}
	}
	if cfg.RPMModel > 0 && f.rpm[key.Model] >= cfg.RPMModel {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED, 2000, nil
	}
	if cfg.TPMModel > 0 && f.tpm[key.Model] > 0 && f.tpm[key.Model]+int64(estTokens) > int64(cfg.TPMModel) {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED, 2000, nil
	}
	f.rpm[key.Model]++
	return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0, nil
}

func (f *fakeDistributedStore) RecordTokens(_ context.Context, _ int64, key AcquireKey, _ GovernorConfig, totalTokens int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail {
		return errors.New("redis down")
	}
	if f.tpm == nil {
		f.tpm = map[string]int64{}
	}
	f.tpm[key.Model] += totalTokens
	f.recToks += totalTokens
	return nil
}

func TestMultiReplicaSharedQuotaAndOutageFallback(t *testing.T) {
	shared := &fakeDistributedStore{}
	cfg := DefaultGovernorConfig()
	cfg.RPMModel = 3
	cfg.RPMUser = 100
	cfg.RPMWorkspace = 100
	cfg.QuotaMode = QuotaModeRedis
	cfg.RedisFailMode = RedisFailModeLocalFallback

	// Two independent Governor replicas sharing one distributed store enforce total RPM=3 (not 6).
	repA := NewGovernorWithStore(cfg, shared)
	repB := NewGovernorWithStore(cfg, shared)
	key := AcquireKey{Lane: LaneInteractive, Workspace: "default", User: "u1", Model: "m1"}

	if repA.Stats().QuotaScope != QuotaScopeDistributedRedis {
		t.Fatalf("expected distributed_redis scope, got %s", repA.Stats().QuotaScope)
	}
	for i := 0; i < 3; i++ {
		gov := repA
		if i%2 == 1 {
			gov = repB
		}
		if code, _ := gov.CheckAndReserveRate(key, 10); code != pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED {
			t.Fatalf("call %d should succeed, got %v", i, code)
		}
	}
	// 4th call on either replica must be rejected.
	if code, _ := repB.CheckAndReserveRate(key, 10); code != pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED {
		t.Fatalf("expected 4th cross-replica call to be RATE_LIMITED, got %v", code)
	}

	// Simulate Redis outage -> local_fallback keeps serving using single-instance window.
	shared.mu.Lock()
	shared.fail = true
	shared.mu.Unlock()
	if code, _ := repA.CheckAndReserveRate(key, 10); code != pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED {
		t.Fatalf("expected local_fallback to allow call during Redis outage, got %v", code)
	}
	if repA.Stats().RedisFallbacks != 1 {
		t.Fatalf("expected RedisFallbacks=1, got %d", repA.Stats().RedisFallbacks)
	}

	// Simulate fail_closed replica during Redis outage -> rejects cleanly.
	closedCfg := cfg
	closedCfg.RedisFailMode = RedisFailModeFailClosed
	repClosed := NewGovernorWithStore(closedCfg, shared)
	if code, _ := repClosed.CheckAndReserveRate(key, 10); code != pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED {
		t.Fatalf("expected fail_closed to reject during Redis outage, got %v", code)
	}
	if repClosed.Stats().RedisFailClosed != 1 {
		t.Fatalf("expected RedisFailClosed=1, got %d", repClosed.Stats().RedisFailClosed)
	}

	// Redis recovers -> cluster-wide accounting resumes automatically without restart.
	shared.mu.Lock()
	shared.fail = false
	shared.mu.Unlock()
	if code, _ := repA.CheckAndReserveRate(key, 10); code != pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED {
		t.Fatalf("expected resumed Redis store to still enforce RPM=3, got %v", code)
	}

	// Verify RecordUsage forwards known tokens asynchronously.
	repA.RecordUsage(key, &pb.ModelUsage{Status: pb.ModelUsageStatus_MODEL_USAGE_STATUS_KNOWN, PromptTokens: 10, CompletionTokens: 5, TotalTokens: 15})
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		shared.mu.Lock()
		got := shared.recToks
		shared.mu.Unlock()
		if got == 15 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("expected distributed store to record 15 tokens")
}
