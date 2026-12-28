package platform

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

type Dependencies struct {
	DB, ModelDB, AuditDB, ReadOnly, Preview *pgxpool.Pool
	Redis                                   *redis.Client
}

func parsePoolLimit(raw string, def, minVal, maxVal int32) int32 {
	if strings.TrimSpace(raw) == "" {
		return def
	}
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil {
		return def
	}
	if int32(n) < minVal {
		return minVal
	}
	if int32(n) > maxVal {
		return maxVal
	}
	return int32(n)
}

func pool(ctx context.Context, key, url, role string, limit, minConns int32) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil || url == "" || cfg.ConnConfig.User != role {
		return nil, fmt.Errorf("%s must specify the %s role", key, role)
	}
	cfg.MaxConns = limit
	if minConns > 0 && minConns <= limit {
		cfg.MinConns = minConns
	}
	cfg.ConnConfig.ConnectTimeout = 2 * time.Second
	cfg.ConnConfig.RuntimeParams["application_name"] = "forma-core"
	if role == "forma_readonly" {
		cfg.ConnConfig.RuntimeParams["default_transaction_read_only"] = "on"
	}
	return pgxpool.NewWithConfig(ctx, cfg)
}

func Open(ctx context.Context, get func(string) string) (*Dependencies, error) {
	opt, err := redis.ParseURL(get("REDIS_URL"))
	if err != nil {
		return nil, errors.New("invalid or missing REDIS_URL")
	}
	opt.DialTimeout = time.Second
	opt.ReadTimeout = time.Second
	opt.WriteTimeout = time.Second
	opt.ContextTimeoutEnabled = true
	opt.MaxRetries = -1
	mainLimit := parsePoolLimit(get("CORE_DB_MAX_CONNS"), 40, 8, 80)
	db, err := pool(ctx, "CORE_DATABASE_URL", get("CORE_DATABASE_URL"), "forma_core", mainLimit, 8)
	if err != nil {
		return nil, err
	}
	modelLimit := parsePoolLimit(get("CORE_MODEL_DB_MAX_CONNS"), 8, 2, 24)
	modelDB, err := pool(ctx, "CORE_DATABASE_URL", get("CORE_DATABASE_URL"), "forma_core", modelLimit, 2)
	if err != nil {
		db.Close()
		return nil, err
	}
	auditCfg, err := pgxpool.ParseConfig(get("CORE_DATABASE_URL"))
	if err != nil {
		modelDB.Close()
		db.Close()
		return nil, err
	}
	auditCfg.MaxConns = 8
	auditCfg.MinConns = 2
	auditCfg.ConnConfig.ConnectTimeout = 2 * time.Second
	auditCfg.ConnConfig.RuntimeParams["application_name"] = "forma-core-audit"
	// Non-transactional read-RPC OK audit inserts stay synchronously visible in PG before
	// RPC return while avoiding per-RPC WAL fsync stalls under high AI concurrency.
	// Mutations, transactional audits, and failure audits always use deps.DB (synchronous_commit=on).
	auditCfg.ConnConfig.RuntimeParams["synchronous_commit"] = "off"
	auditDB, err := pgxpool.NewWithConfig(ctx, auditCfg)
	if err != nil {
		modelDB.Close()
		db.Close()
		return nil, err
	}
	ro, err := pool(ctx, "CORE_READONLY_DATABASE_URL", get("CORE_READONLY_DATABASE_URL"), "forma_readonly", 4, 1)
	if err != nil {
		auditDB.Close()
		modelDB.Close()
		db.Close()
		return nil, err
	}
	preview, err := pool(ctx, "CORE_PREVIEW_DATABASE_URL", get("CORE_PREVIEW_DATABASE_URL"), "forma_preview", 4, 1)
	if err != nil {
		ro.Close()
		auditDB.Close()
		modelDB.Close()
		db.Close()
		return nil, err
	}
	return &Dependencies{DB: db, ModelDB: modelDB, AuditDB: auditDB, ReadOnly: ro, Preview: preview, Redis: redis.NewClient(opt)}, nil
}

// OpenModelGateway opens only the minimal dependencies required by a standalone
// ModelGatewayService process (core DB pool for short credential resolution +
// optional Redis client for multi-replica quota coordination).
func OpenModelGateway(ctx context.Context, get func(string) string) (*Dependencies, error) {
	modelLimit := parsePoolLimit(get("CORE_MODEL_DB_MAX_CONNS"), 8, 2, 24)
	db, err := pool(ctx, "CORE_DATABASE_URL", get("CORE_DATABASE_URL"), "forma_core", modelLimit, 2)
	if err != nil {
		return nil, err
	}
	var rdb *redis.Client
	if rawRedis := get("REDIS_URL"); rawRedis != "" {
		opt, err := redis.ParseURL(rawRedis)
		if err != nil {
			db.Close()
			return nil, errors.New("invalid REDIS_URL")
		}
		opt.DialTimeout = time.Second
		opt.ReadTimeout = time.Second
		opt.WriteTimeout = time.Second
		opt.ContextTimeoutEnabled = true
		opt.MaxRetries = -1
		rdb = redis.NewClient(opt)
	}
	return &Dependencies{DB: db, ModelDB: db, Redis: rdb}, nil
}

func (d *Dependencies) Close() {
	if d.Redis != nil {
		d.Redis.Close()
	}
	if d.Preview != nil {
		d.Preview.Close()
	}
	if d.ReadOnly != nil {
		d.ReadOnly.Close()
	}
	if d.AuditDB != nil && d.AuditDB != d.DB {
		d.AuditDB.Close()
	}
	if d.ModelDB != nil && d.ModelDB != d.DB {
		d.ModelDB.Close()
	}
	if d.DB != nil {
		d.DB.Close()
	}
}

// ModelGatewayChecks returns readiness checks for a standalone model-gateway process.
func (d *Dependencies) ModelGatewayChecks(requireRedis bool) Checks {
	c := Checks{
		"postgres":   d.DB.Ping,
		"migrations": func(ctx context.Context) error { return migrations.Ready(ctx, d.DB) },
	}
	if requireRedis && d.Redis != nil {
		c["redis"] = func(ctx context.Context) error { return d.Redis.Ping(ctx).Err() }
	}
	return c
}

type Checks map[string]func(context.Context) error

func (d *Dependencies) Checks() Checks {
	return Checks{
		"postgres":   d.DB.Ping,
		"preview":    d.Preview.Ping,
		"readonly":   d.ReadOnly.Ping,
		"migrations": func(ctx context.Context) error { return migrations.Ready(ctx, d.DB) },
		"redis":      func(ctx context.Context) error { return d.Redis.Ping(ctx).Err() },
	}
}
