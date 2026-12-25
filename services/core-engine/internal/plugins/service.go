package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const maxPluginRecords = 200

type Service struct {
	db        *pgxpool.Pool
	readonly  *pgxpool.Pool
	validator *registry.Validator
	worker    WorkerRunner
	outbound  OutboundPolicy
}

func New(db, readonly *pgxpool.Pool, validator *registry.Validator, worker WorkerRunner, outbound OutboundPolicy) *Service {
	return &Service{
		db:        db,
		readonly:  readonly,
		validator: validator,
		worker:    worker,
		outbound:  outbound,
	}
}

type RegisteredPlugin struct {
	ID        string
	PluginKey string
	Version   string
	Kind      string
	Digest    string
	Status    string
	Manifest  Manifest
	Config    map[string]any
}

type InvokeRequest struct {
	PluginKey string
	Version   string
	Resource  string
	ActionID  string
	RequestID string
}

type InvokeResponse struct {
	PluginKey   string
	Version     string
	Kind        string
	Summary     string
	Output      map[string]any
	RecordCount int
	DurationMs  int64
}

func requireAdmin(p gateway.Principal) error {
	if p.Service != "bff" || p.Scope != "human" || (!slices.Contains(p.Roles, "admin") && !slices.Contains(p.Roles, "super_admin")) {
		return status.Error(codes.PermissionDenied, "admin role required for plugin management")
	}
	return nil
}

// Register validates manifest + config, computes digest, and installs the plugin in DISABLED state.
func (s *Service) Register(ctx context.Context, p gateway.Principal, m Manifest, cfg map[string]any, reqID string) (RegisteredPlugin, error) {
	if err := requireAdmin(p); err != nil {
		return RegisteredPlugin{}, err
	}
	if err := ValidateManifest(m); err != nil {
		return RegisteredPlugin{}, status.Errorf(codes.InvalidArgument, "invalid manifest: %v", err)
	}
	if err := ValidateConfig(m, cfg); err != nil {
		return RegisteredPlugin{}, status.Errorf(codes.InvalidArgument, "invalid config: %v", err)
	}
	digest, err := CanonicalDigest(m)
	if err != nil {
		return RegisteredPlugin{}, status.Error(codes.Internal, "failed to hash manifest")
	}
	if cfg == nil {
		cfg = map[string]any{}
	}
	rawManifest, err := json.Marshal(m)
	if err != nil {
		return RegisteredPlugin{}, err
	}
	rawConfig, err := json.Marshal(cfg)
	if err != nil {
		return RegisteredPlugin{}, err
	}

	var out RegisteredPlugin
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		locked, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if err := requireAdmin(locked); err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_plugins
			(workspace_id, plugin_key, version, kind, manifest, digest, config, status, installed_by)
			VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, 'disabled', $8::uuid)
			RETURNING id::text, status`,
			locked.WorkspaceID, m.PluginKey, m.Version, m.Kind, rawManifest, digest, rawConfig, locked.UserID,
		).Scan(&out.ID, &out.Status)
		if err != nil {
			return err
		}
		return writePluginAudit(ctx, tx, locked, "plugin.register", m.PluginKey, m.PluginKey+"@"+m.Version, reqID, map[string]any{
			"result": "OK",
			"kind":   m.Kind,
			"digest": digest,
		})
	})
	if err != nil {
		return RegisteredPlugin{}, err
	}
	out.PluginKey = m.PluginKey
	out.Version = m.Version
	out.Kind = m.Kind
	out.Digest = digest
	out.Manifest = m
	out.Config = cfg
	return out, nil
}

// SetStatus enables or disables an exact (pluginKey, version) and records an audit entry.
func (s *Service) SetStatus(ctx context.Context, p gateway.Principal, pluginKey, version, nextStatus, reqID string) error {
	if err := requireAdmin(p); err != nil {
		return err
	}
	if nextStatus != "enabled" && nextStatus != "disabled" {
		return status.Error(codes.InvalidArgument, "status must be enabled or disabled")
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		locked, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if err := requireAdmin(locked); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE forma_sys.sys_plugins
			SET status=$1, updated_at=now()
			WHERE workspace_id=$2 AND plugin_key=$3 AND version=$4`,
			nextStatus, locked.WorkspaceID, pluginKey, version)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return status.Error(codes.NotFound, "plugin version not found")
		}
		action := "plugin.enable"
		if nextStatus == "disabled" {
			action = "plugin.disable"
		}
		return writePluginAudit(ctx, tx, locked, action, pluginKey, pluginKey+"@"+version, reqID, map[string]any{
			"result": "OK",
			"status": nextStatus,
		})
	})
}

// RegisterWebhookEndpoint stores a validated outbound webhook destination and its signing secret.
func (s *Service) RegisterWebhookEndpoint(ctx context.Context, p gateway.Principal, endpointRef, targetURL, secretValue, reqID string) error {
	if err := requireAdmin(p); err != nil {
		return err
	}
	if !pluginKeyPattern.MatchString(endpointRef) {
		return status.Error(codes.InvalidArgument, "invalid endpointRef")
	}
	if _, err := s.outbound.ValidateWebhookURL(targetURL, nil); err != nil {
		return status.Errorf(codes.InvalidArgument, "blocked webhook URL: %v", err)
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		locked, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if err := requireAdmin(locked); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO forma_sys.sys_webhook_endpoints
			(workspace_id, endpoint_ref, target_url, secret_value, enabled, updated_at)
			VALUES ($1, $2, $3, $4, true, now())
			ON CONFLICT (workspace_id, endpoint_ref)
			DO UPDATE SET target_url=EXCLUDED.target_url, secret_value=EXCLUDED.secret_value, enabled=true, updated_at=now()`,
			locked.WorkspaceID, endpointRef, targetURL, secretValue)
		if err != nil {
			return err
		}
		return writePluginAudit(ctx, tx, locked, "plugin.webhook.register", "webhook", endpointRef, reqID, map[string]any{
			"result": "OK",
		})
	})
}

// Invoke enforces exact version, enabled status, manifest digest, M4-2 field/row/mask policies,
// isolated Worker or guarded Webhook execution, timeout, and structured audit logging.
func (s *Service) Invoke(ctx context.Context, p gateway.Principal, req InvokeRequest) (InvokeResponse, error) {
	start := time.Now()
	target := req.PluginKey + "@" + req.Version
	auditFailure := func(code, reason string) {
		_ = pgx.BeginFunc(context.Background(), s.db, func(tx pgx.Tx) error {
			return writePluginAudit(context.Background(), tx, p, "plugin.invoke", req.Resource, target, req.RequestID, map[string]any{
				"result": code,
				"reason": reason,
			})
		})
	}

	var plugin RegisteredPlugin
	var snap registry.Snapshot
	var locked gateway.Principal
	var scope gateway.PluginDataScope
	var activeFields map[string]map[string]any
	var webhookURL, webhookSecret string

	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var err error
		locked, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		var rawManifest, rawConfig []byte
		err = tx.QueryRow(ctx, `SELECT id::text, kind, manifest, digest, config, status
			FROM forma_sys.sys_plugins
			WHERE workspace_id=$1 AND plugin_key=$2 AND version=$3 FOR SHARE`,
			locked.WorkspaceID, req.PluginKey, req.Version,
		).Scan(&plugin.ID, &plugin.Kind, &rawManifest, &plugin.Digest, &rawConfig, &plugin.Status)
		if errors.Is(err, pgx.ErrNoRows) {
			return status.Error(codes.NotFound, "plugin version not found")
		}
		if err != nil {
			return err
		}
		if plugin.Status != "enabled" {
			return status.Error(codes.FailedPrecondition, "plugin is disabled")
		}
		if err := json.Unmarshal(rawManifest, &plugin.Manifest); err != nil {
			return status.Error(codes.FailedPrecondition, "corrupted plugin manifest")
		}
		if err := json.Unmarshal(rawConfig, &plugin.Config); err != nil {
			return status.Error(codes.FailedPrecondition, "corrupted plugin config")
		}
		digest, err := CanonicalDigest(plugin.Manifest)
		if err != nil || digest != plugin.Digest {
			return status.Error(codes.FailedPrecondition, "plugin manifest digest mismatch")
		}
		if err := ValidateConfig(plugin.Manifest, plugin.Config); err != nil {
			return status.Errorf(codes.FailedPrecondition, "invalid plugin config: %v", err)
		}

		if plugin.Kind == "webhook" {
			var epEnabled bool
			err = tx.QueryRow(ctx, `SELECT target_url, secret_value, enabled
				FROM forma_sys.sys_webhook_endpoints
				WHERE workspace_id=$1 AND endpoint_ref=$2 FOR SHARE`,
				locked.WorkspaceID, plugin.Manifest.EntryPoint,
			).Scan(&webhookURL, &webhookSecret, &epEnabled)
			if errors.Is(err, pgx.ErrNoRows) || (err == nil && !epEnabled) {
				return status.Error(codes.FailedPrecondition, "webhook endpoint unavailable")
			}
			if err != nil {
				return err
			}
		}

		if req.Resource != "" && plugin.Manifest.HasCapability("read_records") {
			var rev int32
			err = tx.QueryRow(ctx, `SELECT current_revision, data_schema, view_schema, action_schema
				FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2 FOR SHARE`,
				locked.WorkspaceID, req.Resource,
			).Scan(&rev, &snap.Data, &snap.View, &snap.Action)
			if err != nil {
				return err
			}
			if rev < 1 || s.validator.Validate(req.Resource, rev, snap) != nil {
				return status.Error(codes.FailedPrecondition, "invalid published schema")
			}
			activeFields = make(map[string]map[string]any)
			for _, raw := range snap.Data["fields"].([]any) {
				f := raw.(map[string]any)
				if f["deprecatedAt"] == nil {
					activeFields[f["name"].(string)] = f
				}
			}
			scope, err = locked.AuthorizePluginData(req.Resource, "read", activeFields, "src", 0)
			if err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		auditFailure(status.Code(err).String(), "preflight_denied")
		return InvokeResponse{}, err
	}

	records := []map[string]any{}
	if req.Resource != "" && plugin.Manifest.HasCapability("read_records") {
		records, err = s.fetchAuthorizedRecords(ctx, req.Resource, activeFields, scope)
		if err != nil {
			auditFailure(status.Code(err).String(), "record_fetch_failed")
			return InvokeResponse{}, err
		}
	}

	var resp InvokeResponse
	resp.PluginKey = req.PluginKey
	resp.Version = req.Version
	resp.Kind = plugin.Kind
	resp.RecordCount = len(records)

	switch plugin.Kind {
	case "worker":
		wRes, runErr := s.worker.Run(ctx, plugin.Manifest, WorkerPayload{
			RequestID:   req.RequestID,
			WorkspaceID: locked.WorkspaceID,
			ActorID:     locked.UserID,
			Resource:    req.Resource,
			ActionID:    req.ActionID,
			PluginKey:   req.PluginKey,
			Version:     req.Version,
			EntryPoint:  plugin.Manifest.EntryPoint,
			Config:      plugin.Config,
			Records:     records,
			TimeoutMs:   plugin.Manifest.TimeoutMs,
		})
		if runErr != nil {
			code := codes.Internal
			if errors.Is(runErr, context.DeadlineExceeded) {
				code = codes.DeadlineExceeded
			}
			auditFailure(code.String(), "worker_failed")
			return InvokeResponse{}, status.Errorf(code, "plugin worker failed: %v", runErr)
		}
		resp.Summary = wRes.Summary
		resp.Output = wRes.Output

	case "webhook":
		body, _ := json.Marshal(map[string]any{
			"requestId":   req.RequestID,
			"workspaceId": locked.WorkspaceID,
			"resource":    req.Resource,
			"actionId":    req.ActionID,
			"pluginKey":   req.PluginKey,
			"version":     req.Version,
			"config":      plugin.Config,
			"recordCount": len(records),
			"records":     records,
		})
		timeout := time.Duration(plugin.Manifest.TimeoutMs) * time.Millisecond
		whRes, whErr := s.outbound.DispatchWebhook(ctx, webhookURL, plugin.Manifest.AllowedHosts, webhookSecret, body, timeout, req.RequestID)
		if whErr != nil {
			code := codes.Unavailable
			if errors.Is(whErr, context.DeadlineExceeded) {
				code = codes.DeadlineExceeded
			} else if strings.Contains(whErr.Error(), "blocked") || strings.Contains(whErr.Error(), "allowedHosts") || strings.Contains(whErr.Error(), "redirects") {
				code = codes.PermissionDenied
			}
			auditFailure(code.String(), "webhook_failed")
			return InvokeResponse{}, status.Errorf(code, "webhook dispatch failed: %v", whErr)
		}
		resp.Summary = fmt.Sprintf("webhook delivered (HTTP %d)", whRes.StatusCode)
		resp.Output = map[string]any{"statusCode": whRes.StatusCode}
	}

	resp.DurationMs = time.Since(start).Milliseconds()
	_ = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		return writePluginAudit(ctx, tx, locked, "plugin.invoke", req.Resource, target, req.RequestID, map[string]any{
			"result":      "OK",
			"kind":        plugin.Kind,
			"recordCount": resp.RecordCount,
			"durationMs":  resp.DurationMs,
		})
	})
	return resp, nil
}

func (s *Service) fetchAuthorizedRecords(
	ctx context.Context,
	resource string,
	activeFields map[string]map[string]any,
	scope gateway.PluginDataScope,
) ([]map[string]any, error) {
	if s.readonly == nil {
		return nil, status.Error(codes.Unavailable, "readonly pool unavailable")
	}
	fieldNames := make([]string, 0, len(scope.AllowedFields))
	for name := range scope.AllowedFields {
		fieldNames = append(fieldNames, name)
	}
	slices.Sort(fieldNames)
	if len(fieldNames) == 0 {
		return []map[string]any{}, nil
	}

	projections := make([]string, 0, len(fieldNames))
	for _, name := range fieldNames {
		ident := pgx.Identifier{name}.Sanitize()
		col := "src." + ident
		if mask := scope.FieldMasks[name]; mask != gateway.MaskNone {
			projections = append(projections, gateway.MaskColumnSQL(col, mask)+" AS "+ident)
			continue
		}
		f := activeFields[name]
		switch f["type"] {
		case "decimal":
			projections = append(projections, col+"::text AS "+ident)
		case "datetime":
			projections = append(projections, `to_char(`+col+`, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS `+ident)
		default:
			projections = append(projections, col+" AS "+ident)
		}
	}

	where := `WHERE src."deleted_at" IS NULL`
	args := append([]any(nil), scope.RowWhereArgs...)
	if scope.RowWhereSQL != "" {
		where += " AND " + scope.RowWhereSQL
	}
	args = append(args, maxPluginRecords)
	query := fmt.Sprintf(
		`SELECT row_to_json(t.*) FROM (SELECT %s FROM %s AS src %s ORDER BY src."id" ASC LIMIT $%d) AS t`,
		strings.Join(projections, ", "),
		pgx.Identifier{"app_data", resource}.Sanitize(),
		where,
		len(args),
	)

	tx, err := s.readonly.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(ctx, `SET LOCAL statement_timeout='5s'; SET LOCAL search_path=pg_catalog; SET LOCAL TIME ZONE 'UTC'`); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var result []map[string]any
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var item map[string]any
		if err := json.Unmarshal(raw, &item); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func writePluginAudit(ctx context.Context, tx pgx.Tx, p gateway.Principal, action, resource, targetID, reqID string, meta map[string]any) error {
	if reqID == "" {
		reqID = "plugin-op"
	}
	if resource == "" {
		resource = "plugin"
	}
	rawMeta, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO forma_sys.sys_audit_logs
		(workspace_id, actor_id, action, resource, request_id, target_id, metadata)
		VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
		p.WorkspaceID, p.UserID, action, resource, reqID, targetID, rawMeta)
	return err
}
