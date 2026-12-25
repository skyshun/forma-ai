package asyncjobs_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/asyncjobs"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/proposal"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func TestRoutingThresholdAndTemplateAllowlist(t *testing.T) {
	if asyncjobs.ShouldUseAsync(5000, 5000, "standard_table") {
		t.Fatal("expected rowCount == threshold with standard_table to stay sync")
	}
	if !asyncjobs.ShouldUseAsync(5001, 5000, "standard_table") {
		t.Fatal("expected rowCount > threshold to switch to async")
	}
	if !asyncjobs.ShouldUseAsync(5001, 0, "") {
		t.Fatal("expected default threshold 5000 when asyncThresholdRows <= 0")
	}
	if !asyncjobs.ShouldUseAsync(10, 5000, "executive_summary") {
		t.Fatal("expected complex template executive_summary to switch to async")
	}
	if !asyncjobs.ShouldUseAsync(10, 5000, "audit_report") {
		t.Fatal("expected complex template audit_report to switch to async")
	}

	for _, ok := range []string{"standard_table", "executive_summary", "audit_report"} {
		if !asyncjobs.ValidTemplate(ok) {
			t.Errorf("expected template %q to be allowed", ok)
		}
	}
	for _, bad := range []string{"", "custom_macro", "../escape", "vba_sheet"} {
		if asyncjobs.ValidTemplate(bad) {
			t.Errorf("expected template %q to be rejected", bad)
		}
	}
}

func TestAsyncExportLifecycleDeliveryCrashRetryRevocationAndCleanup(t *testing.T) {
	if os.Getenv("FORMA_TEST_ADMIN_URL") == "" {
		t.Skip("set FORMA_TEST_ADMIN_URL to run integration tests")
	}
	ctx := t.Context()
	admin := testdb.New(t)
	if err := migrations.Run(ctx, admin); err != nil {
		t.Fatal(err)
	}
	previewAdmin := testdb.New(t)
	openPool := func(conn *pgx.Conn, role string, ro bool) *pgxpool.Pool {
		pcfg, err := pgxpool.ParseConfig(conn.Config().ConnString())
		if err != nil {
			t.Fatal(err)
		}
		pcfg.ConnConfig.Database = conn.Config().Database
		pcfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			stmt := "SET ROLE " + role
			if ro {
				stmt += "; SET default_transaction_read_only = on; SET statement_timeout = '15s'"
			}
			_, err := c.Exec(ctx, stmt)
			return err
		}
		pool, err := pgxpool.NewWithConfig(ctx, pcfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(pool.Close)
		return pool
	}
	db := openPool(admin, "forma_core", false)
	readonly := openPool(admin, "forma_readonly", true)
	preview := openPool(previewAdmin, "forma_core", false)

	adminEmail := "admin@example.test"
	salesEmail := "sales@example.test"
	viewerEmail := "viewer@example.test"
	pass := "correct-horse-battery-staple"
	if err := gateway.Bootstrap(ctx, db, adminEmail, []byte(pass), "customers.phone"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		WITH u1 AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,$1,password_hash,'Sales'
			FROM forma_sys.sys_users WHERE email=$3 RETURNING id
		), r1 AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','sales','Sales',ARRAY['app:customers:read','app:customers:export','field:customers.phone:read']) RETURNING id
		), u2 AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,$2,password_hash,'Viewer'
			FROM forma_sys.sys_users WHERE email=$3 RETURNING id
		), r2 AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','viewer','Viewer',ARRAY['app:customers:read'])
			ON CONFLICT (workspace_id, code) DO UPDATE SET permissions = EXCLUDED.permissions RETURNING id
		)
		INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
		SELECT 'default',u1.id,r1.id FROM u1 CROSS JOIN r1
		UNION ALL
		SELECT 'default',u2.id,r2.id FROM u2 CROSS JOIN r2`,
		salesEmail, viewerEmail, adminEmail); err != nil {
		t.Fatal(err)
	}

	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     strings.Repeat("02", 32),
		"CORE_AI_KEY":      strings.Repeat("03", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	if err != nil {
		t.Fatal(err)
	}
	auth := gateway.New(db, cfg)
	catalog, err := registry.New(db, nil)
	if err != nil {
		t.Fatal(err)
	}
	propSvc, err := proposal.New(db, preview, nil, catalog.Validator())
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer(grpc.UnaryInterceptor(auth.Unary))
	pb.RegisterAuthServiceServer(srv, auth)
	pb.RegisterProposalServiceServer(srv, propSvc)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(ln)
	t.Cleanup(srv.Stop)
	conn, err := grpc.NewClient(ln.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	authClient := pb.NewAuthServiceClient(conn)
	propClient := pb.NewProposalServiceClient(conn)

	bffCtx := func(token string) context.Context {
		md := metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
		if token != "" {
			md.Set("authorization", "Bearer "+token)
		}
		return metadata.NewOutgoingContext(ctx, md)
	}
	loginPrincipal := func(email string) (string, gateway.Principal) {
		res, err := authClient.Login(bffCtx(""), &pb.LoginRequest{Email: email, Password: pass})
		if err != nil {
			t.Fatal(err)
		}
		p, err := auth.Authenticate(ctx, "bff", res.AccessToken)
		if err != nil {
			t.Fatal(err)
		}
		return res.AccessToken, p
	}
	adminTok, adminP := loginPrincipal(adminEmail)
	_, salesP := loginPrincipal(salesEmail)
	_, viewerP := loginPrincipal(viewerEmail)

	// Publish customers v1 + mount export_excel action in v2.
	dataBytes, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "examples", "schemas", "customer", "data.json"))
	if err != nil {
		t.Fatal(err)
	}
	var dataSchema map[string]any
	if err := json.Unmarshal(dataBytes, &dataSchema); err != nil {
		t.Fatal(err)
	}
	dataSchema["revision"] = 0
	rawCreate, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "customers", "baseRevision": 0, "summary": "Create customers",
		"operations": []any{map[string]any{"op": "create_resource", "dataSchema": dataSchema}},
	})
	p1, err := propClient.CreateProposal(bffCtx(adminTok), &pb.CreateProposalRequest{
		IdempotencyKey: "m46-create-customers", ProposalJson: rawCreate,
	})
	if err != nil {
		t.Fatal(err)
	}
	base0 := int32(0)
	if _, err := propClient.ApproveAndApplyProposal(bffCtx(adminTok), &pb.ApproveAndApplyProposalRequest{
		ProposalId: p1.Proposal.ProposalId, BaseRevision: &base0, PlanHash: p1.Proposal.PlanHash,
	}); err != nil {
		t.Fatal(err)
	}
	rawMount, _ := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "customers", "baseRevision": 1, "summary": "Mount export_excel",
		"operations": []any{map[string]any{
			"op": "mount_action",
			"action": map[string]any{
				"id":         "export_excel",
				"label":      "导出 Excel",
				"scope":      "toolbar",
				"variant":    "outline",
				"icon":       "file-spreadsheet",
				"permission": "app:customers:export",
				"handler": map[string]any{
					"kind":               "builtin_export",
					"format":             "xlsx",
					"columns":            []string{"full_name", "phone", "company", "status"},
					"asyncThresholdRows": 5000,
				},
				"enabled": true,
			},
		}},
	})
	p2, err := propClient.CreateProposal(bffCtx(adminTok), &pb.CreateProposalRequest{
		IdempotencyKey: "m46-mount-export", ProposalJson: rawMount,
	})
	if err != nil {
		t.Fatal(err)
	}
	base1 := int32(1)
	if _, err := propClient.ApproveAndApplyProposal(bffCtx(adminTok), &pb.ApproveAndApplyProposalRequest{
		ProposalId: p2.Proposal.ProposalId, BaseRevision: &base1, PlanHash: p2.Proposal.PlanHash,
	}); err != nil {
		t.Fatal(err)
	}

	artifactDir := t.TempDir()
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	svc := asyncjobs.New(db, readonly, catalog.Validator(), artifactDir)
	svc.SetClock(func() time.Time { return now })

	writeFakeArtifact := func(jobID, body string) (string, string) {
		rel := "default/" + strings.ToLower(jobID) + ".xlsx"
		abs := filepath.Join(artifactDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(abs, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(body))
		return rel, hex.EncodeToString(sum[:])
	}

	// 1. Unauthorized user and non-whitelisted template are rejected at enqueue.
	if _, _, err := svc.EnqueueExport(ctx, viewerP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "executive_summary", IdempotencyKey: "viewer-denied", RequestID: "req-1",
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied for viewer enqueue, got %v", err)
	}
	if _, _, err := svc.EnqueueExport(ctx, salesP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "custom_vba_macro", IdempotencyKey: "bad-tpl", RequestID: "req-2",
	}); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("expected InvalidArgument for unlisted template, got %v", err)
	}

	// 2. Atomic enqueue + idempotency dedupe + outbox event.
	job1, deduped, err := svc.EnqueueExport(ctx, salesP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "executive_summary", IdempotencyKey: "idem-job-1", MaxAttempts: 3, RequestID: "req-3",
	})
	if err != nil || deduped || job1.Status != "queued" || job1.Revision != 2 {
		t.Fatalf("unexpected enqueue result: job=%+v deduped=%v err=%v", job1, deduped, err)
	}
	job1Replay, deduped2, err := svc.EnqueueExport(ctx, salesP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "executive_summary", IdempotencyKey: "idem-job-1", MaxAttempts: 3, RequestID: "req-4",
	})
	if err != nil || !deduped2 || job1Replay.ID != job1.ID {
		t.Fatalf("expected idempotent replay to return existing job: replay=%+v deduped=%v err=%v", job1Replay, deduped2, err)
	}
	outbox, err := svc.FetchPendingOutbox(ctx, "default", 10)
	if err != nil || len(outbox) != 1 || outbox[0].JobID != job1.ID || outbox[0].Attempt != 1 {
		t.Fatalf("expected exactly 1 pending outbox event for job1, got %+v err=%v", outbox, err)
	}
	if err := svc.MarkOutboxSent(ctx, "default", outbox[0].ID); err != nil {
		t.Fatal(err)
	}

	// 3. Queue duplicate delivery & worker crash / lease expiry + stale worker fencing.
	leased1, err := svc.ClaimLease(ctx, "default", job1.ID, "worker-1", 2*time.Minute)
	if err != nil || leased1.Attempt != 1 || leased1.Status != "running" {
		t.Fatalf("worker-1 claim failed: %+v err=%v", leased1, err)
	}
	// Duplicate queue delivery while lease is still active must be rejected.
	if _, err := svc.ClaimLease(ctx, "default", job1.ID, "worker-2", 2*time.Minute); !errors.Is(err, asyncjobs.ErrAlreadyLeased) {
		t.Fatalf("expected ErrAlreadyLeased on duplicate delivery, got %v", err)
	}
	// Simulate worker-1 process crash: advance clock past lease_expires_at.
	now = now.Add(3 * time.Minute)
	leased2, err := svc.ClaimLease(ctx, "default", job1.ID, "worker-2", 2*time.Minute)
	if err != nil || leased2.Attempt != 2 || leased2.WorkerID != "worker-2" {
		t.Fatalf("expected worker-2 to reclaim expired lease at attempt=2, got %+v err=%v", leased2, err)
	}
	// Stale worker-1 wakes up and tries to complete attempt=1 -> fenced!
	rel1, sha1 := writeFakeArtifact(job1.ID, "xlsx-binary-payload-v2")
	if err := svc.CompleteJob(ctx, "default", job1.ID, "worker-1", 1, rel1, sha1, 6000, 15*time.Minute); !errors.Is(err, asyncjobs.ErrLeaseLost) {
		t.Fatalf("expected ErrLeaseLost for stale worker-1, got %v", err)
	}

	// 4. Completion, duplicate post-completion delivery, private download auth, expiration & file cleanup.
	if err := svc.CompleteJob(ctx, "default", job1.ID, "worker-2", 2, rel1, sha1, 6000, 15*time.Minute); err != nil {
		t.Fatalf("worker-2 complete failed: %v", err)
	}
	if _, err := svc.ClaimLease(ctx, "default", job1.ID, "worker-3", 2*time.Minute); !errors.Is(err, asyncjobs.ErrAlreadyTerminal) {
		t.Fatalf("expected ErrAlreadyTerminal after completion, got %v", err)
	}
	dlJob, err := svc.AuthorizeDownload(ctx, salesP, job1.ID, "req-dl-1")
	if err != nil || dlJob.ArtifactPath != rel1 || dlJob.ArtifactSHA256 != sha1 || dlJob.RowCount != 6000 {
		t.Fatalf("expected owner download authorization to succeed: %+v err=%v", dlJob, err)
	}
	// Another user (even admin) cannot download a private user job artifact.
	if _, err := svc.AuthorizeDownload(ctx, adminP, job1.ID, "req-dl-admin"); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied for non-owner download, got %v", err)
	}
	// Advance clock past artifact_expires_at -> download denied and physical file cleaned up.
	now = now.Add(20 * time.Minute)
	if _, err := svc.AuthorizeDownload(ctx, salesP, job1.ID, "req-dl-expired"); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("expected FailedPrecondition for expired artifact, got %v", err)
	}
	cleaned, err := svc.CleanupExpiredArtifacts(ctx, "default", 50)
	if err != nil || cleaned != 1 {
		t.Fatalf("expected 1 expired artifact cleaned, got %d err=%v", cleaned, err)
	}
	if _, err := os.Stat(filepath.Join(artifactDir, filepath.FromSlash(rel1))); !os.IsNotExist(err) {
		t.Fatalf("expected physical artifact file to be removed, stat err=%v", err)
	}
	var dbStatus string
	var dbPath *string
	if err := admin.QueryRow(ctx, `SELECT status, artifact_path FROM forma_sys.sys_async_jobs WHERE id = $1`, job1.ID).Scan(&dbStatus, &dbPath); err != nil {
		t.Fatal(err)
	}
	if dbStatus != "succeeded" || dbPath != nil {
		t.Fatalf("expected job record retained with cleared artifact_path, got status=%q path=%v", dbStatus, dbPath)
	}

	// 5. Retry limit exhaustion (both explicit retryable failures and lease-crash exhaustion).
	jobRetry, _, err := svc.EnqueueExport(ctx, salesP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "audit_report", IdempotencyKey: "idem-retry-limit", MaxAttempts: 2, RequestID: "req-retry",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ClaimLease(ctx, "default", jobRetry.ID, "w-a", time.Minute); err != nil {
		t.Fatal(err)
	}
	st1, err := svc.FailJob(ctx, "default", jobRetry.ID, "w-a", 1, "transient network blip", true)
	if err != nil || st1 != "queued" {
		t.Fatalf("expected first retryable failure to requeue, got status=%q err=%v", st1, err)
	}
	// Outbox must now contain attempt 2 for jobRetry.
	pendingRetry, err := svc.FetchPendingOutbox(ctx, "default", 20)
	if err != nil {
		t.Fatal(err)
	}
	foundAttempt2 := false
	for _, ev := range pendingRetry {
		if ev.JobID == jobRetry.ID && ev.Attempt == 2 {
			foundAttempt2 = true
		}
	}
	if !foundAttempt2 {
		t.Fatalf("expected outbox event for retry attempt 2, got %+v", pendingRetry)
	}
	if _, err := svc.ClaimLease(ctx, "default", jobRetry.ID, "w-b", time.Minute); err != nil {
		t.Fatal(err)
	}
	st2, err := svc.FailJob(ctx, "default", jobRetry.ID, "w-b", 2, "still failing", true)
	if err != nil || st2 != "failed" {
		t.Fatalf("expected failure at max_attempts=2 to transition permanently to failed, got status=%q err=%v", st2, err)
	}
	if _, err := svc.ClaimLease(ctx, "default", jobRetry.ID, "w-c", time.Minute); !errors.Is(err, asyncjobs.ErrAlreadyTerminal) {
		t.Fatalf("expected ErrAlreadyTerminal after retry exhaustion, got %v", err)
	}

	// Crash-based retry exhaustion when max_attempts == 1.
	jobCrashMax, _, err := svc.EnqueueExport(ctx, salesP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "standard_table", IdempotencyKey: "idem-crash-max", MaxAttempts: 1, RequestID: "req-crash",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ClaimLease(ctx, "default", jobCrashMax.ID, "w-crash", time.Minute); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Minute)
	if _, err := svc.ClaimLease(ctx, "default", jobCrashMax.ID, "w-recovery", time.Minute); !errors.Is(err, asyncjobs.ErrMaxRetriesExceeded) {
		t.Fatalf("expected ErrMaxRetriesExceeded on crash recovery beyond max_attempts, got %v", err)
	}
	if err := admin.QueryRow(ctx, `SELECT status FROM forma_sys.sys_async_jobs WHERE id = $1`, jobCrashMax.ID).Scan(&dbStatus); err != nil {
		t.Fatal(err)
	}
	if dbStatus != "failed" {
		t.Fatalf("expected crash-exhausted job to be persisted as failed, got %q", dbStatus)
	}

	// 6. Permission revocation (while queued AND after completion on download + field policy revocation).
	jobQueuedRevoke, _, err := svc.EnqueueExport(ctx, salesP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "executive_summary", IdempotencyKey: "idem-revoke-queued", MaxAttempts: 3, RequestID: "req-rq",
	})
	if err != nil {
		t.Fatal(err)
	}
	jobDoneRevoke, _, err := svc.EnqueueExport(ctx, salesP, asyncjobs.EnqueueRequest{
		Resource: "customers", ActionID: "export_excel", ExpectedRev: 2,
		TemplateID: "executive_summary", IdempotencyKey: "idem-revoke-done", MaxAttempts: 3, RequestID: "req-rd",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ClaimLease(ctx, "default", jobDoneRevoke.ID, "w-done", 2*time.Minute); err != nil {
		t.Fatal(err)
	}
	relDone, shaDone := writeFakeArtifact(jobDoneRevoke.ID, "xlsx-completed-before-revoke")
	if err := svc.CompleteJob(ctx, "default", jobDoneRevoke.ID, "w-done", 1, relDone, shaDone, 50, 30*time.Minute); err != nil {
		t.Fatal(err)
	}

	// Revoke export permission from sales role.
	if _, err := admin.Exec(ctx, `
		UPDATE forma_sys.sys_roles
		SET permissions = ARRAY['app:customers:read','field:customers.phone:read']
		WHERE workspace_id = 'default' AND code = 'sales'`); err != nil {
		t.Fatal(err)
	}
	// Case A: revoked while queued -> ClaimLease denies and marks job failed.
	if _, err := svc.ClaimLease(ctx, "default", jobQueuedRevoke.ID, "w-rev", 2*time.Minute); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied on claim after permission revocation, got %v", err)
	}
	if err := admin.QueryRow(ctx, `SELECT status FROM forma_sys.sys_async_jobs WHERE id = $1`, jobQueuedRevoke.ID).Scan(&dbStatus); err != nil {
		t.Fatal(err)
	}
	if dbStatus != "failed" {
		t.Fatalf("expected revoked queued job to be marked failed, got %q", dbStatus)
	}
	// Case B: revoked after completion -> AuthorizeDownload denies even though artifact is fresh.
	if _, err := svc.AuthorizeDownload(ctx, salesP, jobDoneRevoke.ID, "req-dl-revoked"); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied on download after export permission revocation, got %v", err)
	}

	// Case C: restore export permission, but revoke field read via M4-2 sys_field_policies -> download still denied.
	if _, err := admin.Exec(ctx, `
		UPDATE forma_sys.sys_roles
		SET permissions = ARRAY['app:customers:read','app:customers:export','field:customers.phone:read']
		WHERE workspace_id = 'default' AND code = 'sales'`); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AuthorizeDownload(ctx, salesP, jobDoneRevoke.ID, "req-dl-restored"); err != nil {
		t.Fatalf("expected download to succeed after restoring role permission, got %v", err)
	}
	if _, err := admin.Exec(ctx, `
		INSERT INTO forma_sys.sys_field_policies(workspace_id, role_id, resource, field_name, can_read, can_write, mask_strategy)
		SELECT 'default', id, 'customers', 'phone', false, false, 'none'
		FROM forma_sys.sys_roles WHERE workspace_id = 'default' AND code = 'sales'`); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AuthorizeDownload(ctx, salesP, jobDoneRevoke.ID, "req-dl-field-denied"); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied when M4-2 field policy revokes exported column, got %v", err)
	}

	// Verify audit trail captured enqueue, succeeded, download, failed, revocation, and expiration cleanup.
	for _, action := range []string{
		"async_export.enqueue",
		"async_export.succeeded",
		"async_export.download",
		"async_export.failed",
		"async_export.revoked",
		"async_export.cleanup",
	} {
		var count int
		if err := admin.QueryRow(ctx, `
			SELECT COUNT(*) FROM forma_sys.sys_audit_logs
			WHERE workspace_id = 'default' AND action = $1`, action).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count < 1 {
			t.Errorf("expected at least 1 audit log entry for action %q", action)
		}
	}
}
