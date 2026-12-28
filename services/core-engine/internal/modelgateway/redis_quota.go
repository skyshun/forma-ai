package modelgateway

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/redis/go-redis/v9"
)

const (
	QuotaScopeDistributedRedis = "distributed_redis"
	QuotaModeLocal             = "local"
	QuotaModeRedis             = "redis"
	RedisFailModeLocalFallback = "local_fallback"
	RedisFailModeFailClosed    = "fail_closed"
	DefaultQuotaKeyPrefix      = "forma:m7:quota:"
	defaultRedisQuotaTimeout   = 150 * time.Millisecond
)

// DistributedQuotaStore coordinates 60-second sliding-window RPM/TPM limits across
// multiple Core or standalone Model Gateway replicas.
type DistributedQuotaStore interface {
	CheckAndReserve(ctx context.Context, nowSec int64, key AcquireKey, cfg GovernorConfig, estTokens int32) (pb.ModelErrorCode, int32, error)
	RecordTokens(ctx context.Context, nowSec int64, key AcquireKey, cfg GovernorConfig, totalTokens int64) error
}

// Atomic 60s sliding-window RPM check+reserve & TPM check across all active dimensions in 1 RTT.
// KEYS: N keys (rpm and/or tpm hashes)
// ARGV[1]: nowSec
// ARGV[2]: estTokens
// ARGV[3..]: pairs of (kind ["rpm"|"tpm"], limit) matching KEYS[1..N]
var redisReserveSlidingWindowScript = redis.NewScript(`
local now_sec = tonumber(ARGV[1])
local est_tokens = tonumber(ARGV[2])
local cutoff = now_sec - 59
local n = #KEYS
local rpm_keys = {}

for i = 1, n do
  local key = KEYS[i]
  local kind = ARGV[2 + (i - 1) * 2 + 1]
  local limit = tonumber(ARGV[2 + (i - 1) * 2 + 2])
  local entries = redis.call('HGETALL', key)
  local total = 0
  local oldest = now_sec
  local expired = {}

  for j = 1, #entries, 2 do
    local sec = tonumber(entries[j])
    local val = tonumber(entries[j + 1]) or 0
    if sec == nil or sec < cutoff then
      expired[#expired + 1] = entries[j]
    else
      total = total + val
      if sec < oldest then
        oldest = sec
      end
    end
  end

  if #expired > 0 then
    redis.call('HDEL', key, unpack(expired))
  end

  local retry_sec = (oldest + 60) - now_sec
  if retry_sec < 1 then
    retry_sec = 1
  end

  if kind == 'rpm' then
    if total >= limit then
      return {0, retry_sec * 1000}
    end
    rpm_keys[#rpm_keys + 1] = key
  elseif kind == 'tpm' then
    if total > 0 and (total + est_tokens) > limit then
      return {0, retry_sec * 1000}
    end
  end
end

local now_field = tostring(now_sec)
for i = 1, #rpm_keys do
  redis.call('HINCRBY', rpm_keys[i], now_field, 1)
  redis.call('EXPIRE', rpm_keys[i], 120)
end
return {1, 0}
`)

// Atomic 60s sliding-window TPM usage increment across all active dimensions in 1 RTT.
var redisRecordTokensScript = redis.NewScript(`
local now_field = tostring(ARGV[1])
local tokens = tonumber(ARGV[2])
for i = 1, #KEYS do
  redis.call('HINCRBY', KEYS[i], now_field, tokens)
  redis.call('EXPIRE', KEYS[i], 120)
end
return 1
`)

// RedisQuotaCoordinator executes atomic sliding-window RPM/TPM checks in Redis
// so N replicas enforce a single deployment-wide budget without double-counting races.
type RedisQuotaCoordinator struct {
	client  redis.Scripter
	prefix  string
	timeout time.Duration
}

// NewRedisQuotaCoordinator constructs a Redis-backed quota coordinator.
func NewRedisQuotaCoordinator(client redis.Scripter, prefix string) *RedisQuotaCoordinator {
	p := strings.TrimSpace(prefix)
	if p == "" {
		p = DefaultQuotaKeyPrefix
	}
	return &RedisQuotaCoordinator{
		client:  client,
		prefix:  p,
		timeout: defaultRedisQuotaTimeout,
	}
}

func (r *RedisQuotaCoordinator) CheckAndReserve(
	ctx context.Context,
	nowSec int64,
	key AcquireKey,
	cfg GovernorConfig,
	estTokens int32,
) (pb.ModelErrorCode, int32, error) {
	if r == nil || r.client == nil {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0, nil
	}
	keys := make([]string, 0, 6)
	args := make([]any, 0, 14)
	args = append(args, nowSec, max(estTokens, 0))

	add := func(dim, id, kind string, limit int) {
		if limit <= 0 || id == "" {
			return
		}
		keys = append(keys, fmt.Sprintf("%s%s:%s:%s", r.prefix, kind, dim, id))
		args = append(args, kind, limit)
	}
	add("u", key.User, "rpm", cfg.RPMUser)
	add("w", key.Workspace, "rpm", cfg.RPMWorkspace)
	add("m", key.Model, "rpm", cfg.RPMModel)
	add("u", key.User, "tpm", cfg.TPMUser)
	add("w", key.Workspace, "tpm", cfg.TPMWorkspace)
	add("m", key.Model, "tpm", cfg.TPMModel)

	if len(keys) == 0 {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0, nil
	}
	opCtx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	res, err := redisReserveSlidingWindowScript.Run(opCtx, r.client, keys, args...).Int64Slice()
	if err != nil {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0, err
	}
	if len(res) >= 2 && res[0] == 0 {
		return pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED, int32(res[1]), nil
	}
	return pb.ModelErrorCode_MODEL_ERROR_CODE_UNSPECIFIED, 0, nil
}

func (r *RedisQuotaCoordinator) RecordTokens(
	ctx context.Context,
	nowSec int64,
	key AcquireKey,
	cfg GovernorConfig,
	totalTokens int64,
) error {
	if r == nil || r.client == nil || totalTokens <= 0 {
		return nil
	}
	keys := make([]string, 0, 3)
	if key.User != "" && cfg.TPMUser > 0 {
		keys = append(keys, fmt.Sprintf("%stpm:u:%s", r.prefix, key.User))
	}
	if key.Workspace != "" && cfg.TPMWorkspace > 0 {
		keys = append(keys, fmt.Sprintf("%stpm:w:%s", r.prefix, key.Workspace))
	}
	if key.Model != "" && cfg.TPMModel > 0 {
		keys = append(keys, fmt.Sprintf("%stpm:m:%s", r.prefix, key.Model))
	}
	if len(keys) == 0 {
		return nil
	}
	opCtx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	return redisRecordTokensScript.Run(opCtx, r.client, keys, strconv.FormatInt(nowSec, 10), totalTokens).Err()
}
