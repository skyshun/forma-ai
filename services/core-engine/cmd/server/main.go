package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/forma-ai/forma/services/core-engine/internal/adminsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/aisession"
	"github.com/forma-ai/forma/services/core-engine/internal/copilotthread"
	"github.com/forma-ai/forma/services/core-engine/internal/crud"
	"github.com/forma-ai/forma/services/core-engine/internal/exportsvc"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/modelgateway"
	"github.com/forma-ai/forma/services/core-engine/internal/models"
	"github.com/forma-ai/forma/services/core-engine/internal/platform"
	"github.com/forma-ai/forma/services/core-engine/internal/proposal"
	"github.com/forma-ai/forma/services/core-engine/internal/readquery"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		slog.Error("core command failed", "error", err)
		os.Exit(1)
	}
}

func port(key, fallback string) (string, error) {
	v := os.Getenv(key)
	if v == "" {
		return fallback, nil
	}
	n, err := strconv.ParseUint(v, 10, 16)
	if err != nil || n == 0 {
		return "", fmt.Errorf("invalid %s", key)
	}
	return v, nil
}

func run(ctx context.Context, args []string) error {
	if len(args) == 1 && args[0] == "migrate" {
		ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
		defer cancel()
		url := os.Getenv("CORE_MIGRATION_DATABASE_URL")
		if url == "" {
			return errors.New("missing CORE_MIGRATION_DATABASE_URL")
		}
		db, err := pgx.Connect(ctx, url)
		if err != nil {
			return errors.New("cannot connect to migration database")
		}
		defer db.Close(context.Background())
		if err = migrations.Run(ctx, db); err != nil {
			return err
		}
		slog.Info("system migrations current")
		return nil
	}
	hp, err := port("CORE_HTTP_PORT", "8080")
	if err != nil {
		return err
	}
	if len(args) == 1 && args[0] == "healthcheck" {
		client := http.Client{Timeout: 2 * time.Second}
		resp, err := client.Get("http://127.0.0.1:" + hp + "/readyz")
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			return errors.New("core not ready")
		}
		return nil
	}
	if len(args) == 1 && (args[0] == "bootstrap-admin" || args[0] == "disable-user" || args[0] == "enable-user" || args[0] == "preflight-m5" || args[0] == "upgrade-super-admin") {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		deps, err := platform.Open(ctx, os.Getenv)
		if err != nil {
			return err
		}
		defer deps.Close()
		if migrations.Ready(ctx, deps.DB) != nil {
			return errors.New("system migrations not ready")
		}
		if args[0] == "preflight-m5" {
			report, err := gateway.PreflightM5(ctx, deps.DB, "default", os.Getenv("FORMA_SUPER_ADMIN_ID"))
			if err != nil {
				return err
			}
			enc := json.NewEncoder(os.Stdout)
			enc.SetIndent("", "  ")
			if err := enc.Encode(report); err != nil {
				return err
			}
			if report.Status != "ready" {
				return errors.New("m5 preflight blocked: inspect report remediationSteps")
			}
			return nil
		}
		if args[0] == "upgrade-super-admin" {
			res, err := gateway.UpgradeLegacyWorkspace(ctx, deps.DB, "default", os.Getenv("FORMA_SUPER_ADMIN_ID"))
			if err != nil {
				return err
			}
			slog.Info("m5 super_admin upgrade complete", "user_id", res.DesignatedSuperAdminID, "already_upgraded", res.AlreadyUpgraded, "active_super_admins", res.ActiveSuperAdminCount)
			return nil
		}
		email := os.Getenv("FORMA_OPERATOR_EMAIL")
		if args[0] != "bootstrap-admin" {
			return gateway.SetEnabled(ctx, deps.DB, email, args[0] == "enable-user")
		}
		// Password is supplied once over stdin, never through argv or service configuration.
		input, err := io.ReadAll(io.LimitReader(os.Stdin, 75))
		if err != nil || len(input) >= 75 {
			return errors.New("expected a single password line on stdin")
		}
		defer clear(input)
		password := bytes.TrimSuffix(bytes.TrimSuffix(input, []byte("\n")), []byte("\r"))
		if bytes.ContainsAny(password, "\r\n") {
			return errors.New("expected one password line")
		}
		var fields []string
		if keys := os.Getenv("FORMA_ADMIN_FIELD_KEYS"); keys != "" {
			fields = strings.Split(keys, ",")
		}
		return gateway.Bootstrap(ctx, deps.DB, email, password, fields...)
	}
	if len(args) == 1 && args[0] == "model-gateway" {
		return runModelGateway(ctx, hp)
	}
	if len(args) != 0 {
		return errors.New("usage: core-engine [migrate|healthcheck|bootstrap-admin|disable-user|enable-user|preflight-m5|upgrade-super-admin|model-gateway]")
	}
	gp, err := port("CORE_GRPC_PORT", "50051")
	if err != nil {
		return err
	}
	deps, err := platform.Open(ctx, os.Getenv)
	if err != nil {
		return err
	}
	defer deps.Close()
	cfg, err := gateway.LoadConfig(os.Getenv)
	if err != nil {
		return err
	}
	auth := gateway.New(deps.DB, cfg).WithAuditDB(deps.AuditDB)
	catalog, err := registry.New(deps.DB, deps.Redis)
	if err != nil {
		return err
	}
	proposals, err := proposal.New(deps.DB, deps.Preview, deps.Redis, catalog.Validator())
	if err != nil {
		return err
	}
	httpLn, err := net.Listen("tcp", ":"+hp)
	if err != nil {
		return err
	}
	defer httpLn.Close()
	host := os.Getenv("CORE_GRPC_HOST")
	if host == "" {
		host = "127.0.0.1"
	}
	rpcLn, err := net.Listen("tcp", net.JoinHostPort(host, gp))
	if err != nil {
		return err
	}
	defer rpcLn.Close()
	records := crud.New(deps.DB, catalog.Validator())
	queries := readquery.New(deps.DB, deps.ReadOnly, catalog.Validator())
	exports := exportsvc.New(deps.DB, deps.ReadOnly, catalog.Validator())
	sessions := aisession.New(deps.DB)
	threads := copilotthread.New(deps.DB)
	cleanupCtx, stopCleanup := context.WithCancel(ctx)
	defer stopCleanup()
	go sessions.RunCleanup(cleanupCtx)
	go threads.RunBackgroundCleanup(cleanupCtx)
	modelPool := deps.ModelDB
	if modelPool == nil {
		modelPool = deps.DB
	}
	modelSvc := models.New(modelPool, os.Getenv)
	modelTransport := modelgateway.NewTransportManager()
	modelGovCfg := modelgateway.LoadGovernorConfig(os.Getenv)
	var quotaStore modelgateway.DistributedQuotaStore
	if modelGovCfg.QuotaMode == modelgateway.QuotaModeRedis && deps.Redis != nil {
		quotaStore = modelgateway.NewRedisQuotaCoordinator(deps.Redis, modelGovCfg.QuotaKeyPrefix)
	}
	modelGov := modelgateway.NewGovernorWithStore(modelGovCfg, quotaStore)
	modelRuntime := modelgateway.NewRuntimeWithGovernor(modelSvc, modelTransport, modelGov)
	defer func() {
		drainCtx, drainCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer drainCancel()
		_ = modelRuntime.Shutdown(drainCtx)
	}()
	if err = platform.Serve(ctx, httpLn, rpcLn, deps.Checks(), auth, catalog, proposals, records, queries, exports, sessions, modelSvc, modelgateway.New(modelPool, modelRuntime), adminsvc.New(deps.DB), threads); err != nil {
		return err
	}
	slog.Info("core stopped cleanly")
	return nil
}

func runModelGateway(ctx context.Context, hp string) error {
	gp, err := port("CORE_GRPC_PORT", "50051")
	if err != nil {
		return err
	}
	deps, err := platform.OpenModelGateway(ctx, os.Getenv)
	if err != nil {
		return err
	}
	defer deps.Close()
	cfg, err := gateway.LoadConfig(os.Getenv)
	if err != nil {
		return err
	}
	auth := gateway.New(deps.DB, cfg).WithAuditDB(deps.AuditDB)
	httpLn, err := net.Listen("tcp", ":"+hp)
	if err != nil {
		return err
	}
	defer httpLn.Close()
	host := os.Getenv("CORE_GRPC_HOST")
	if host == "" {
		host = "127.0.0.1"
	}
	rpcLn, err := net.Listen("tcp", net.JoinHostPort(host, gp))
	if err != nil {
		return err
	}
	defer rpcLn.Close()
	modelSvc := models.New(deps.DB, os.Getenv)
	modelTransport := modelgateway.NewTransportManager()
	modelGovCfg := modelgateway.LoadGovernorConfig(os.Getenv)
	var quotaStore modelgateway.DistributedQuotaStore
	requireRedis := false
	if modelGovCfg.QuotaMode == modelgateway.QuotaModeRedis && deps.Redis != nil {
		quotaStore = modelgateway.NewRedisQuotaCoordinator(deps.Redis, modelGovCfg.QuotaKeyPrefix)
		requireRedis = modelGovCfg.RedisFailMode == modelgateway.RedisFailModeFailClosed
	}
	modelGov := modelgateway.NewGovernorWithStore(modelGovCfg, quotaStore)
	modelRuntime := modelgateway.NewRuntimeWithGovernor(modelSvc, modelTransport, modelGov)
	defer func() {
		drainCtx, drainCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer drainCancel()
		_ = modelRuntime.Shutdown(drainCtx)
	}()
	if err = platform.ServeModelGateway(ctx, httpLn, rpcLn, deps.ModelGatewayChecks(requireRedis), auth, modelgateway.New(deps.DB, modelRuntime)); err != nil {
		return err
	}
	slog.Info("standalone model-gateway stopped cleanly")
	return nil
}
