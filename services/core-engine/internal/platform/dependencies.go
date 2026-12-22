package platform

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

type Dependencies struct {
	DB, ReadOnly, Preview *pgxpool.Pool
	Redis                 *redis.Client
}

func pool(ctx context.Context, key, url, role string, limit int32) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil || url == "" || cfg.ConnConfig.User != role {
		return nil, fmt.Errorf("%s must specify the %s role", key, role)
	}
	cfg.MaxConns = limit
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
	db, err := pool(ctx, "CORE_DATABASE_URL", get("CORE_DATABASE_URL"), "forma_core", 16)
	if err != nil {
		return nil, err
	}
	ro, err := pool(ctx, "CORE_READONLY_DATABASE_URL", get("CORE_READONLY_DATABASE_URL"), "forma_readonly", 4)
	if err != nil {
		db.Close()
		return nil, err
	}
	preview, err := pool(ctx, "CORE_PREVIEW_DATABASE_URL", get("CORE_PREVIEW_DATABASE_URL"), "forma_preview", 4)
	if err != nil {
		ro.Close()
		db.Close()
		return nil, err
	}
	return &Dependencies{DB: db, ReadOnly: ro, Preview: preview, Redis: redis.NewClient(opt)}, nil
}

func (d *Dependencies) Close() {
	d.Redis.Close()
	d.Preview.Close()
	d.ReadOnly.Close()
	d.DB.Close()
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
