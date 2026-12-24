package asyncjobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	JobTypeExportXLSX = "export_xlsx"
	DefaultMaxRetries = 3
)

var (
	ErrAlreadyLeased      = errors.New("job currently leased by active worker")
	ErrAlreadyTerminal    = errors.New("job already finished")
	ErrMaxRetriesExceeded = errors.New("job exceeded max retry attempts")
	ErrLeaseLost          = errors.New("worker lease lost or stale attempt")

	sha256Pattern      = regexp.MustCompile(`^[a-f0-9]{64}$`)
	artifactKeyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9/_-]{2,180}\.xlsx$`)
)

// AllowedTemplates restricts complex XLSX formatting to vetted built-in templates.
var AllowedTemplates = map[string]bool{
	"standard_table":    true,
	"executive_summary": true,
	"audit_report":      true,
}

func ValidTemplate(id string) bool {
	return AllowedTemplates[id]
}

// ShouldUseAsync decides whether an export must switch from synchronous streaming
// to an asynchronous job based on the resource's configured threshold or complex template.
func ShouldUseAsync(rowCount, asyncThresholdRows int, templateID string) bool {
	if asyncThresholdRows < 1 {
		asyncThresholdRows = 5000
	}
	if templateID != "" && templateID != "standard_table" {
		return true
	}
	return rowCount > asyncThresholdRows
}

type ExportParams struct {
	ActionID   string   `json:"actionId"`
	Filters    string   `json:"filters"`
	SortField  string   `json:"sortField,omitempty"`
	SortDir    string   `json:"sortDir,omitempty"`
	Columns    []string `json:"columns"`
	TemplateID string   `json:"templateId"`
}

type Job struct {
	ID                string
	WorkspaceID       string
	JobType           string
	Resource          string
	Revision          int32
	Status            string
	RequestedBy       string
	IdempotencyKey    string
	TemplateID        string
	Params            ExportParams
	Attempt           int
	MaxAttempts       int
	WorkerID          string
	LeaseExpiresAt    *time.Time
	ArtifactPath      string
	ArtifactSHA256    string
	ArtifactExpiresAt *time.Time
	RowCount          int
	ErrorMessage      string
}

type OutboxEvent struct {
	ID          string
	EventType   string
	JobID       string
	Attempt     int
	AvailableAt time.Time
}

type Service struct {
	db          *pgxpool.Pool
	readonly    *pgxpool.Pool
	validator   *registry.Validator
	artifactDir string
	now         func() time.Time
}

func New(db, readonly *pgxpool.Pool, validator *registry.Validator, artifactDir string) *Service {
	return &Service{
		db:          db,
		readonly:    readonly,
		validator:   validator,
		artifactDir: artifactDir,
		now:         func() time.Time { return time.Now().UTC() },
	}
}

// SetClock allows deterministic expiration and lease-timeout verification in tests.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

type EnqueueRequest struct {
	Resource       string
	ActionID       string
	ExpectedRev    int32
	FiltersJSON    string
	SortField      string
	SortDir        string
	TemplateID     string
	IdempotencyKey string
	MaxAttempts    int
	RequestID      string
}

// EnqueueExport verifies export & column permissions under live LockGrants, enforces template
// allowlist, deduplicates by idempotency key, and writes sys_async_jobs + sys_outbox atomically.
func (s *Service) EnqueueExport(ctx context.Context, p gateway.Principal, req EnqueueRequest) (Job, bool, error) {
	if p.Service != "bff" || p.Scope != "human" {
		return Job{}, false, status.Error(codes.PermissionDenied, "human session required")
	}
	if strings.TrimSpace(req.IdempotencyKey) == "" || len(req.IdempotencyKey) > 128 {
		return Job{}, false, status.Error(codes.InvalidArgument, "valid idempotency key required")
	}
	templateID := req.TemplateID
	if templateID == "" {
		templateID = "standard_table"
	}
	if !ValidTemplate(templateID) {
		return Job{}, false, status.Errorf(codes.InvalidArgument, "unsupported export template %q", templateID)
	}
	maxAttempts := req.MaxAttempts
	if maxAttempts == 0 {
		maxAttempts = DefaultMaxRetries
	}
	if maxAttempts < 1 || maxAttempts > 5 {
		return Job{}, false, status.Error(codes.InvalidArgument, "maxAttempts must be between 1 and 5")
	}

	var job Job
	var replayed bool
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		locked, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		cols, rev, err := s.verifyExportGrants(ctx, tx, locked, req.Resource, req.ActionID, req.ExpectedRev)
		if err != nil {
			return err
		}

		// Idempotent replay check before inserting a new job.
		existing, found, err := loadJobByIdempotency(ctx, tx, locked.WorkspaceID, locked.UserID, JobTypeExportXLSX, req.IdempotencyKey)
		if err != nil {
			return err
		}
		if found {
			job = existing
			replayed = true
			return nil
		}

		params := ExportParams{
			ActionID:   req.ActionID,
			Filters:    req.FiltersJSON,
			SortField:  req.SortField,
			SortDir:    req.SortDir,
			Columns:    cols,
			TemplateID: templateID,
		}
		rawParams, err := json.Marshal(params)
		if err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_async_jobs
			(workspace_id, job_type, resource, revision, status, requested_by, idempotency_key,
			 template_id, params, attempt, max_attempts)
			VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7, $8::jsonb, 0, $9)
			RETURNING id::text`,
			locked.WorkspaceID, JobTypeExportXLSX, req.Resource, rev, locked.UserID,
			req.IdempotencyKey, templateID, rawParams, maxAttempts,
		).Scan(&job.ID)
		if err != nil {
			return err
		}
		// Atomically write outbox event in the same transaction.
		if _, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_outbox
			(workspace_id, event_type, job_id, attempt, available_at)
			VALUES ($1, 'async_export.queued', $2::uuid, 1, $3)`,
			locked.WorkspaceID, job.ID, s.now()); err != nil {
			return err
		}
		job.WorkspaceID = locked.WorkspaceID
		job.JobType = JobTypeExportXLSX
		job.Resource = req.Resource
		job.Revision = rev
		job.Status = "queued"
		job.RequestedBy = locked.UserID
		job.IdempotencyKey = req.IdempotencyKey
		job.TemplateID = templateID
		job.Params = params
		job.MaxAttempts = maxAttempts

		return writeJobAudit(ctx, tx, locked.WorkspaceID, locked.UserID, "async_export.enqueue", req.Resource, job.ID, req.RequestID, map[string]any{
			"result":     "OK",
			"templateId": templateID,
			"revision":   rev,
		})
	})
	return job, replayed, err
}

// FetchPendingOutbox returns unsent outbox events ready for delivery.
func (s *Service) FetchPendingOutbox(ctx context.Context, workspaceID string, limit int) ([]OutboxEvent, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rows, err := s.db.Query(ctx, `SELECT id::text, event_type, job_id::text, attempt, available_at
		FROM forma_sys.sys_outbox
		WHERE workspace_id=$1 AND sent_at IS NULL AND available_at <= $2
		ORDER BY available_at ASC, id ASC LIMIT $3`, workspaceID, s.now(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []OutboxEvent
	for rows.Next() {
		var ev OutboxEvent
		if err := rows.Scan(&ev.ID, &ev.EventType, &ev.JobID, &ev.Attempt, &ev.AvailableAt); err != nil {
			return nil, err
		}
		events = append(events, ev)
	}
	return events, rows.Err()
}

func (s *Service) MarkOutboxSent(ctx context.Context, workspaceID, eventID string) error {
	_, err := s.db.Exec(ctx, `UPDATE forma_sys.sys_outbox SET sent_at=$1
		WHERE workspace_id=$2 AND id=$3::uuid AND sent_at IS NULL`, s.now(), workspaceID, eventID)
	return err
}

// ClaimLease atomically leases a queued job or reclaims an interrupted job whose lease expired.
// Handles duplicate queue delivery (ErrAlreadyLeased / ErrAlreadyTerminal), retry limit
// exhaustion (ErrMaxRetriesExceeded -> status='failed'), and live permission revocation!
func (s *Service) ClaimLease(ctx context.Context, workspaceID, jobID, workerID string, leaseTTL time.Duration) (Job, error) {
	if strings.TrimSpace(workerID) == "" {
		return Job{}, status.Error(codes.InvalidArgument, "workerID required")
	}
	if leaseTTL <= 0 || leaseTTL > 5*time.Minute {
		leaseTTL = 30 * time.Second
	}
	now := s.now()
	var claimed Job
	var outcomeErr error
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		job, err := loadJobForUpdate(ctx, tx, workspaceID, jobID)
		if err != nil {
			return err
		}
		if job.Status == "succeeded" || job.Status == "failed" {
			return ErrAlreadyTerminal
		}
		if job.Status == "running" {
			if job.LeaseExpiresAt != nil && job.LeaseExpiresAt.After(now) {
				// Duplicate queue delivery while active worker still holds lease.
				return ErrAlreadyLeased
			}
			// Previous worker crashed / lease expired! Check retry limit.
			if job.Attempt >= job.MaxAttempts {
				if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_async_jobs
					SET status='failed', worker_id=NULL, lease_expires_at=NULL,
					    error_message='max retry attempts exceeded after worker interruption', updated_at=$1
					WHERE workspace_id=$2 AND id=$3::uuid`, now, workspaceID, jobID); err != nil {
					return err
				}
				if err := writeJobAudit(ctx, tx, workspaceID, job.RequestedBy, "async_export.failed", job.Resource, jobID, "worker-retry-limit", map[string]any{
					"result":  "FailedPrecondition",
					"reason":  "max_retries_exceeded",
					"attempt": job.Attempt,
				}); err != nil {
					return err
				}
				outcomeErr = ErrMaxRetriesExceeded
				return nil
			}
		} else if job.Attempt >= job.MaxAttempts {
			if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_async_jobs
				SET status='failed', error_message='max retry attempts exceeded', updated_at=$1
				WHERE workspace_id=$2 AND id=$3::uuid`, now, workspaceID, jobID); err != nil {
				return err
			}
			outcomeErr = ErrMaxRetriesExceeded
			return nil
		}

		// Live permission re-check for the requesting user before executing!
		allowed, err := s.userStillAllowedExport(ctx, tx, workspaceID, job.RequestedBy, job.Resource, job.Params.Columns)
		if err != nil {
			return err
		}
		if !allowed {
			if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_async_jobs
				SET status='failed', worker_id=NULL, lease_expires_at=NULL,
				    error_message='export permission revoked before execution', updated_at=$1
				WHERE workspace_id=$2 AND id=$3::uuid`, now, workspaceID, jobID); err != nil {
				return err
			}
			if err := writeJobAudit(ctx, tx, workspaceID, job.RequestedBy, "async_export.revoked", job.Resource, jobID, "worker-perm-revoked", map[string]any{
				"result": "PermissionDenied",
			}); err != nil {
				return err
			}
			outcomeErr = status.Error(codes.PermissionDenied, "export permission revoked")
			return nil
		}

		nextAttempt := job.Attempt + 1
		leaseUntil := now.Add(leaseTTL)
		if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_async_jobs
			SET status='running', attempt=$1, worker_id=$2, lease_expires_at=$3, updated_at=$4
			WHERE workspace_id=$5 AND id=$6::uuid`,
			nextAttempt, workerID, leaseUntil, now, workspaceID, jobID); err != nil {
			return err
		}
		job.Status = "running"
		job.Attempt = nextAttempt
		job.WorkerID = workerID
		job.LeaseExpiresAt = &leaseUntil
		claimed = job
		return nil
	})
	if err != nil {
		return Job{}, err
	}
	if outcomeErr != nil {
		return Job{}, outcomeErr
	}
	return claimed, nil
}

// CompleteJob records the private artifact key, SHA-256 checksum, and expiration time,
// fenced strictly by (workerID, attempt) so zombie workers cannot corrupt newer runs.
func (s *Service) CompleteJob(ctx context.Context, workspaceID, jobID, workerID string, attempt int, artifactKey, sha256Hex string, rowCount int, artifactTTL time.Duration) error {
	if !artifactKeyPattern.MatchString(artifactKey) || strings.Contains(artifactKey, "..") {
		return status.Error(codes.InvalidArgument, "invalid artifact key")
	}
	if !sha256Pattern.MatchString(sha256Hex) || rowCount < 0 {
		return status.Error(codes.InvalidArgument, "invalid artifact checksum or row count")
	}
	if artifactTTL <= 0 {
		artifactTTL = 30 * time.Minute
	}
	now := s.now()
	expiresAt := now.Add(artifactTTL)
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var resource, requester string
		err := tx.QueryRow(ctx, `UPDATE forma_sys.sys_async_jobs
			SET status='succeeded', artifact_path=$1, artifact_sha256=$2, artifact_expires_at=$3,
			    row_count=$4, worker_id=NULL, lease_expires_at=NULL, error_message=NULL, updated_at=$5
			WHERE workspace_id=$6 AND id=$7::uuid AND status='running' AND worker_id=$8 AND attempt=$9
			RETURNING resource, requested_by`,
			artifactKey, sha256Hex, expiresAt, rowCount, now, workspaceID, jobID, workerID, attempt,
		).Scan(&resource, &requester)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrLeaseLost
		}
		if err != nil {
			return err
		}
		return writeJobAudit(ctx, tx, workspaceID, requester, "async_export.succeeded", resource, jobID, "worker-complete", map[string]any{
			"result":   "OK",
			"attempt":  attempt,
			"rowCount": rowCount,
			"sha256":   sha256Hex,
		})
	})
}

// FailJob handles explicit worker errors; if retryable and attempt < max_attempts,
// requeues and writes a new outbox event in the same transaction; otherwise marks failed.
func (s *Service) FailJob(ctx context.Context, workspaceID, jobID, workerID string, attempt int, reason string, retryable bool) (finalStatus string, err error) {
	now := s.now()
	if len(reason) > 256 {
		reason = reason[:256]
	}
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		job, err := loadJobForUpdate(ctx, tx, workspaceID, jobID)
		if err != nil {
			return err
		}
		if job.Status != "running" || job.WorkerID != workerID || job.Attempt != attempt {
			return ErrLeaseLost
		}
		if retryable && job.Attempt < job.MaxAttempts {
			finalStatus = "queued"
			if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_async_jobs
				SET status='queued', worker_id=NULL, lease_expires_at=NULL, error_message=$1, updated_at=$2
				WHERE workspace_id=$3 AND id=$4::uuid`, reason, now, workspaceID, jobID); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_outbox
				(workspace_id, event_type, job_id, attempt, available_at)
				VALUES ($1, 'async_export.retry', $2::uuid, $3, $4)
				ON CONFLICT (workspace_id, job_id, attempt) DO NOTHING`,
				workspaceID, jobID, job.Attempt+1, now)
			return err
		}
		finalStatus = "failed"
		if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_async_jobs
			SET status='failed', worker_id=NULL, lease_expires_at=NULL, error_message=$1, updated_at=$2
			WHERE workspace_id=$3 AND id=$4::uuid`, reason, now, workspaceID, jobID); err != nil {
			return err
		}
		return writeJobAudit(ctx, tx, workspaceID, job.RequestedBy, "async_export.failed", job.Resource, jobID, "worker-fail", map[string]any{
			"result":  "FailedPrecondition",
			"attempt": attempt,
		})
	})
	return finalStatus, err
}

// AuthorizeDownload verifies job ownership, LIVE export + column permissions (rejecting
// revoked users even after job succeeded), succeeded status, and artifact non-expiration.
func (s *Service) AuthorizeDownload(ctx context.Context, p gateway.Principal, jobID, reqID string) (Job, error) {
	if p.Service != "bff" || p.Scope != "human" {
		return Job{}, status.Error(codes.PermissionDenied, "human session required")
	}
	now := s.now()
	var job Job
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		locked, err := p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		j, err := loadJob(ctx, tx, locked.WorkspaceID, jobID)
		if err != nil {
			return err
		}
		if j.RequestedBy != locked.UserID {
			return status.Error(codes.PermissionDenied, "export job belongs to another user")
		}
		// Re-check live export & column permissions on download!
		if !locked.Allows("app:" + j.Resource + ":export") {
			return status.Error(codes.PermissionDenied, "export permission revoked")
		}
		var snap registry.Snapshot
		var rev int32
		if err := tx.QueryRow(ctx, `SELECT current_revision, data_schema, view_schema, action_schema
			FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2 FOR SHARE`,
			locked.WorkspaceID, j.Resource).Scan(&rev, &snap.Data, &snap.View, &snap.Action); err != nil {
			return err
		}
		fieldByName := make(map[string]map[string]any)
		for _, raw := range snap.Data["fields"].([]any) {
			f := raw.(map[string]any)
			fieldByName[f["name"].(string)] = f
		}
		for _, col := range j.Params.Columns {
			f := fieldByName[col]
			if f == nil || f["deprecatedAt"] != nil {
				return status.Error(codes.PermissionDenied, "exported field no longer available")
			}
			key, _ := f["permissionKey"].(string)
			if !locked.AllowsFieldNamed(j.Resource, col, "export", key) {
				return status.Error(codes.PermissionDenied, "column export permission revoked")
			}
		}
		if j.Status != "succeeded" || j.ArtifactPath == "" {
			return status.Error(codes.FailedPrecondition, "export artifact not ready")
		}
		if j.ArtifactExpiresAt == nil || !j.ArtifactExpiresAt.After(now) {
			return status.Error(codes.FailedPrecondition, "export artifact expired")
		}
		job = j
		return writeJobAudit(ctx, tx, locked.WorkspaceID, locked.UserID, "async_export.download", j.Resource, j.ID, reqID, map[string]any{
			"result": "OK",
			"sha256": j.ArtifactSHA256,
		})
	})
	return job, err
}

// CleanupExpiredArtifacts deletes expired private artifact files from disk and clears
// artifact_path in sys_async_jobs while preserving job and audit history.
func (s *Service) CleanupExpiredArtifacts(ctx context.Context, workspaceID string, limit int) (int, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	now := s.now()
	type expiredRow struct {
		id, path, resource, requester string
	}
	var targets []expiredRow
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, artifact_path, resource, requested_by
			FROM forma_sys.sys_async_jobs
			WHERE workspace_id=$1 AND artifact_path IS NOT NULL AND artifact_expires_at <= $2
			ORDER BY artifact_expires_at ASC LIMIT $3 FOR UPDATE SKIP LOCKED`,
			workspaceID, now, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r expiredRow
			if err := rows.Scan(&r.id, &r.path, &r.resource, &r.requester); err != nil {
				return err
			}
			targets = append(targets, r)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for _, t := range targets {
			if err := s.removeArtifactFile(t.path); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_async_jobs
				SET artifact_path=NULL, updated_at=$1 WHERE workspace_id=$2 AND id=$3::uuid`,
				now, workspaceID, t.id); err != nil {
				return err
			}
			_ = writeJobAudit(ctx, tx, workspaceID, t.requester, "async_export.cleanup", t.resource, t.id, "artifact-gc", map[string]any{
				"result": "OK",
			})
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return len(targets), nil
}

func (s *Service) removeArtifactFile(relKey string) error {
	if strings.TrimSpace(s.artifactDir) == "" || !artifactKeyPattern.MatchString(relKey) || strings.Contains(relKey, "..") {
		return nil
	}
	rootAbs, err := filepath.Abs(s.artifactDir)
	if err != nil {
		return err
	}
	full := filepath.Clean(filepath.Join(rootAbs, filepath.FromSlash(relKey)))
	rel, err := filepath.Rel(rootAbs, full)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return fmt.Errorf("artifact path escapes storage root")
	}
	if err := os.Remove(full); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (s *Service) verifyExportGrants(ctx context.Context, tx pgx.Tx, p gateway.Principal, resource, actionID string, expectedRev int32) ([]string, int32, error) {
	if !p.Allows("app:" + resource + ":export") {
		return nil, 0, status.Error(codes.PermissionDenied, "export access denied")
	}
	var rev int32
	var snap registry.Snapshot
	if err := tx.QueryRow(ctx, `SELECT current_revision, data_schema, view_schema, action_schema
		FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2 FOR SHARE`,
		p.WorkspaceID, resource).Scan(&rev, &snap.Data, &snap.View, &snap.Action); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, 0, status.Error(codes.NotFound, "resource not found")
		}
		return nil, 0, err
	}
	if rev < 1 || s.validator.Validate(resource, rev, snap) != nil {
		return nil, 0, status.Error(codes.FailedPrecondition, "invalid published schema")
	}
	if expectedRev > 0 && rev != expectedRev {
		return nil, 0, status.Error(codes.Aborted, "resource revision changed")
	}
	var handler map[string]any
	for _, raw := range snap.Action["actions"].([]any) {
		item := raw.(map[string]any)
		if item["id"] == actionID && item["enabled"] != false {
			h := item["handler"].(map[string]any)
			if h["kind"] == "builtin_export" && h["format"] == "xlsx" {
				handler = h
				break
			}
		}
	}
	if handler == nil {
		return nil, 0, status.Error(codes.NotFound, "export action not found")
	}
	fieldByName := make(map[string]map[string]any)
	var defaultCols []string
	for _, raw := range snap.Data["fields"].([]any) {
		f := raw.(map[string]any)
		if f["deprecatedAt"] != nil {
			continue
		}
		name := f["name"].(string)
		fieldByName[name] = f
		key, _ := f["permissionKey"].(string)
		if p.AllowsFieldNamed(resource, name, "export", key) {
			defaultCols = append(defaultCols, name)
		}
	}
	var cols []string
	if rawCols, ok := handler["columns"].([]any); ok && len(rawCols) > 0 {
		for _, item := range rawCols {
			name := item.(string)
			f := fieldByName[name]
			if f == nil {
				return nil, 0, status.Error(codes.FailedPrecondition, "export column unavailable")
			}
			key, _ := f["permissionKey"].(string)
			if !p.AllowsFieldNamed(resource, name, "export", key) {
				return nil, 0, status.Error(codes.PermissionDenied, "column export denied")
			}
			cols = append(cols, name)
		}
	} else {
		cols = defaultCols
	}
	if len(cols) == 0 {
		return nil, 0, status.Error(codes.PermissionDenied, "no exportable columns")
	}
	return cols, rev, nil
}

func (s *Service) userStillAllowedExport(ctx context.Context, tx pgx.Tx, workspaceID, userID, resource string, cols []string) (bool, error) {
	rows, err := tx.Query(ctx, `SELECT r.id::text, r.code, r.permissions
		FROM forma_sys.sys_users u
		JOIN forma_sys.sys_user_roles m ON (u.workspace_id,u.id)=(m.workspace_id,m.user_id)
		JOIN forma_sys.sys_roles r ON (m.workspace_id,m.role_id)=(r.workspace_id,r.id)
		WHERE u.workspace_id=$1 AND u.id=$2::uuid AND u.status='active'
		ORDER BY r.id FOR SHARE OF u,m,r`, workspaceID, userID)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	p := gateway.Principal{UserID: userID, WorkspaceID: workspaceID, Service: "bff", Scope: "human"}
	var roleIDs []string
	for rows.Next() {
		var rid, code string
		var grants []string
		if err := rows.Scan(&rid, &code, &grants); err != nil {
			return false, err
		}
		roleIDs = append(roleIDs, rid)
		p.Roles = append(p.Roles, code)
		p.Permissions = append(p.Permissions, grants...)
		p.RoleGrants = append(p.RoleGrants, gateway.RoleGrant{ID: rid, Code: code, Permissions: grants})
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	if !p.Allows("app:" + resource + ":export") {
		return false, nil
	}
	// Load field policies for this user's roles.
	if len(roleIDs) > 0 {
		frows, err := tx.Query(ctx, `SELECT role_id::text, resource, field_name, can_read, can_write, mask_strategy
			FROM forma_sys.sys_field_policies
			WHERE workspace_id=$1 AND role_id = ANY($2::uuid[]) FOR SHARE`, workspaceID, roleIDs)
		if err != nil {
			return false, err
		}
		defer frows.Close()
		for frows.Next() {
			var fp gateway.FieldPolicy
			var mask string
			if err := frows.Scan(&fp.RoleID, &fp.Resource, &fp.FieldName, &fp.CanRead, &fp.CanWrite, &mask); err != nil {
				return false, err
			}
			fp.MaskStrategy = gateway.MaskStrategy(mask)
			p.FieldPolicies = append(p.FieldPolicies, fp)
		}
		if err := frows.Err(); err != nil {
			return false, err
		}
	}
	var dataSchema map[string]any
	if err := tx.QueryRow(ctx, `SELECT data_schema FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2 FOR SHARE`,
		workspaceID, resource).Scan(&dataSchema); err != nil {
		return false, err
	}
	fieldByName := make(map[string]map[string]any)
	for _, raw := range dataSchema["fields"].([]any) {
		f := raw.(map[string]any)
		fieldByName[f["name"].(string)] = f
	}
	for _, col := range cols {
		f := fieldByName[col]
		if f == nil || f["deprecatedAt"] != nil {
			return false, nil
		}
		key, _ := f["permissionKey"].(string)
		if !p.AllowsFieldNamed(resource, col, "export", key) {
			return false, nil
		}
	}
	return true, nil
}

const selectJobCols = `SELECT id::text, workspace_id, job_type, resource, revision, status, requested_by,
	idempotency_key, template_id, params, attempt, max_attempts, coalesce(worker_id,''),
	lease_expires_at, coalesce(artifact_path,''), coalesce(artifact_sha256,''),
	artifact_expires_at, row_count, coalesce(error_message,'') FROM forma_sys.sys_async_jobs`

func scanJob(row pgx.Row) (Job, error) {
	var j Job
	var rawParams []byte
	err := row.Scan(
		&j.ID, &j.WorkspaceID, &j.JobType, &j.Resource, &j.Revision, &j.Status, &j.RequestedBy,
		&j.IdempotencyKey, &j.TemplateID, &rawParams, &j.Attempt, &j.MaxAttempts, &j.WorkerID,
		&j.LeaseExpiresAt, &j.ArtifactPath, &j.ArtifactSHA256, &j.ArtifactExpiresAt, &j.RowCount, &j.ErrorMessage,
	)
	if err != nil {
		return Job{}, err
	}
	if len(rawParams) > 0 {
		_ = json.Unmarshal(rawParams, &j.Params)
	}
	return j, nil
}

func loadJob(ctx context.Context, tx pgx.Tx, workspaceID, jobID string) (Job, error) {
	j, err := scanJob(tx.QueryRow(ctx, selectJobCols+` WHERE workspace_id=$1 AND id=$2::uuid`, workspaceID, jobID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Job{}, status.Error(codes.NotFound, "async job not found")
	}
	return j, err
}

func loadJobForUpdate(ctx context.Context, tx pgx.Tx, workspaceID, jobID string) (Job, error) {
	j, err := scanJob(tx.QueryRow(ctx, selectJobCols+` WHERE workspace_id=$1 AND id=$2::uuid FOR UPDATE`, workspaceID, jobID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Job{}, status.Error(codes.NotFound, "async job not found")
	}
	return j, err
}

func loadJobByIdempotency(ctx context.Context, tx pgx.Tx, workspaceID, userID, jobType, key string) (Job, bool, error) {
	j, err := scanJob(tx.QueryRow(ctx, selectJobCols+` WHERE workspace_id=$1 AND requested_by=$2 AND job_type=$3 AND idempotency_key=$4`,
		workspaceID, userID, jobType, key))
	if errors.Is(err, pgx.ErrNoRows) {
		return Job{}, false, nil
	}
	if err != nil {
		return Job{}, false, err
	}
	return j, true, nil
}

func writeJobAudit(ctx context.Context, tx pgx.Tx, workspaceID, actorID, action, resource, targetID, reqID string, meta map[string]any) error {
	if reqID == "" {
		reqID = "async-export"
	}
	rawMeta, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO forma_sys.sys_audit_logs
		(workspace_id, actor_id, action, resource, request_id, target_id, metadata)
		VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
		workspaceID, actorID, action, resource, reqID, targetID, rawMeta)
	return err
}
