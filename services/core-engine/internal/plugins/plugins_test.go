package plugins_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/plugins"
	"github.com/forma-ai/forma/services/core-engine/internal/proposal"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
	"github.com/forma-ai/forma/services/core-engine/migrations"
	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"net"
)

func loadExampleManifest(t *testing.T) plugins.Manifest {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "examples", "plugins", "customer-sync", "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m plugins.Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestManifestConfigAndOutboundGuardrails(t *testing.T) {
	m := loadExampleManifest(t)
	if err := plugins.ValidateManifest(m); err != nil {
		t.Fatalf("expected valid example manifest: %v", err)
	}
	if err := plugins.ValidateConfig(m, map[string]any{
		"tagPrefix":   "crm",
		"apiTokenRef": "CRM_SYNC_TOKEN",
	}); err != nil {
		t.Fatalf("expected valid config: %v", err)
	}
	// Reject inline plaintext secret on secretRef field
	if err := plugins.ValidateConfig(m, map[string]any{
		"tagPrefix":   "crm",
		"apiTokenRef": "sk-plaintext-secret-12345",
	}); err == nil {
		t.Fatal("accepted inline plaintext secret in secretRef field")
	}
	// Reject path traversal in entryPoint
	bad := m
	bad.EntryPoint = "../escape.mjs"
	if err := plugins.ValidateManifest(bad); err == nil {
		t.Fatal("accepted path traversal in entryPoint")
	}

	// Outbound SSRF policy blocks http, private IPs, loopback, metadata IP, localhost, userinfo, and unlisted hosts.
	policy := plugins.OutboundPolicy{}
	for _, blocked := range []string{
		"http://hooks.example.com/notify",
		"https://127.0.0.1/hook",
		"https://169.254.169.254/latest/meta-data/",
		"https://10.0.0.8/internal",
		"https://localhost/hook",
		"https://service.internal/hook",
		"https://user:pass@hooks.example.com/hook",
		"https://evil.example.org/hook",
	} {
		if _, err := policy.ValidateWebhookURL(blocked, []string{"hooks.example.com"}); err == nil {
			t.Errorf("expected outbound URL %q to be blocked", blocked)
		}
	}
	if _, err := policy.ValidateWebhookURL("https://hooks.example.com/events", []string{"hooks.example.com"}); err != nil {
		t.Fatalf("expected allowed https host to pass: %v", err)
	}
}

func TestIsolatedWorkerSubprocessAndTimeout(t *testing.T) {
	m := loadExampleManifest(t)
	rootDir := filepath.Join("..", "..", "..", "..", "examples", "plugins")
	runner := plugins.WorkerRunner{RootDir: rootDir}

	// Inject a host secret into current process env and verify the worker subprocess does NOT inherit it.
	t.Setenv("CORE_BFF_KEY", "super-secret-host-key")
	t.Setenv("POSTGRES_PASSWORD", "super-secret-db-pass")

	res, err := runner.Run(t.Context(), m, plugins.WorkerPayload{
		RequestID:   "unit-1",
		WorkspaceID: "default",
		ActorID:     "u-1",
		Resource:    "customers",
		ActionID:    "sync",
		PluginKey:   m.PluginKey,
		Version:     m.Version,
		EntryPoint:  m.EntryPoint,
		Config:      map[string]any{"tagPrefix": "crm", "apiTokenRef": "CRM_SYNC_TOKEN"},
		Records:     []map[string]any{{"full_name": "甲", "phone": "139****0001", "status": "active"}},
		TimeoutMs:   m.TimeoutMs,
	})
	if err != nil {
		t.Fatalf("worker run failed: %v", err)
	}
	if !res.OK || res.Output["envClean"] != true || res.Output["total"] != float64(1) {
		t.Fatalf("unexpected worker output: %+v", res)
	}

	// Hard timeout kills hanging worker process.
	slow := m
	slow.TimeoutMs = 250
	_, err = runner.Run(t.Context(), slow, plugins.WorkerPayload{
		RequestID:  "unit-timeout",
		PluginKey:  slow.PluginKey,
		Version:    slow.Version,
		EntryPoint: slow.EntryPoint,
		Config:     map[string]any{"tagPrefix": "crm", "apiTokenRef": "CRM_SYNC_TOKEN", "simulateDelayMs": 5000},
		Records:    []map[string]any{},
		TimeoutMs:  slow.TimeoutMs,
	})
	if err != context.DeadlineExceeded {
		t.Fatalf("expected DeadlineExceeded for slow worker, got %v", err)
	}
}

func TestPluginLifecyclePoliciesWebhookAndAudit(t *testing.T) {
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
	pass := "correct-horse-battery-staple"
	if err := gateway.Bootstrap(ctx, db, adminEmail, []byte(pass), "customers.phone"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		WITH u AS (
			INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
			SELECT workspace_id,$1,password_hash,'Sales'
			FROM forma_sys.sys_users WHERE email=$2 RETURNING id
		), r AS (
			INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
			VALUES ('default','sales','Sales',ARRAY['app:customers:read','field:customers.phone:read']) RETURNING id
		)
		INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
		SELECT 'default',u.id,r.id FROM u CROSS JOIN r`, salesEmail, adminEmail); err != nil {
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
	t.Cleanup(func() { conn.Close() })
	authClient := pb.NewAuthServiceClient(conn)
	propClient := pb.NewProposalServiceClient(conn)

	bffCtx := func(token string) context.Context {
		md := metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"])
		if token != "" {
			md.Set("authorization", "Bearer "+token)
		}
		return metadata.NewOutgoingContext(ctx, md)
	}
	adminLogin, err := authClient.Login(bffCtx(""), &pb.LoginRequest{Email: adminEmail, Password: pass})
	if err != nil {
		t.Fatal(err)
	}
	// Publish customers v1 + seed 3 rows (active, lead, paused)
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
	p1, err := propClient.CreateProposal(bffCtx(adminLogin.AccessToken), &pb.CreateProposalRequest{
		IdempotencyKey: "m43-create-customers", ProposalJson: rawCreate,
	})
	if err != nil {
		t.Fatal(err)
	}
	base0 := int32(0)
	if _, err := propClient.ApproveAndApplyProposal(bffCtx(adminLogin.AccessToken), &pb.ApproveAndApplyProposalRequest{
		ProposalId: p1.Proposal.ProposalId, BaseRevision: &base0, PlanHash: p1.Proposal.PlanHash,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		INSERT INTO app_data.customers (full_name, phone, company, status) VALUES
		('甲', '13900000001', '星河科技', 'active'),
		('乙', '13900000002', '星河科技', 'lead'),
		('丙', '13900000003', '远航科技', 'paused')
	`); err != nil {
		t.Fatal(err)
	}

	// Apply M4-2 field mask + row policy to sales role
	if err := gateway.UpsertFieldPolicy(ctx, db, "default", "sales", "customers", "phone", true, false, gateway.MaskPhone); err != nil {
		t.Fatal(err)
	}
	if err := gateway.UpsertRowPolicy(ctx, db, "default", "sales", "customers", "status", "in", []any{"active", "lead"}); err != nil {
		t.Fatal(err)
	}

	makePrincipal := func(email, password string) gateway.Principal {
		loginRes, err := authClient.Login(bffCtx(""), &pb.LoginRequest{Email: email, Password: password})
		if err != nil {
			t.Fatal(err)
		}
		p, err := auth.Authenticate(ctx, "bff", loginRes.AccessToken)
		if err != nil {
			t.Fatalf("authenticate failed: %v", err)
		}
		return p
	}
	adminP := makePrincipal(adminEmail, pass)
	salesP := makePrincipal(salesEmail, pass)

	// Start local test webhook receiver (with HMAC signature check) & a redirect trap server
	var receivedSig string
	var receivedBody []byte
	webhookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedSig = r.Header.Get("X-Forma-Signature-256")
		receivedBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"accepted":true}`))
	}))
	t.Cleanup(webhookSrv.Close)

	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, webhookSrv.URL, http.StatusFound)
	}))
	t.Cleanup(redirectSrv.Close)

	rootDir := filepath.Join("..", "..", "..", "..", "examples", "plugins")
	svc := plugins.New(db, readonly, catalog.Validator(), plugins.WorkerRunner{RootDir: rootDir}, plugins.OutboundPolicy{AllowLoopbackForTest: true})

	// Non-admin cannot register plugin
	m := loadExampleManifest(t)
	if _, err := svc.Register(ctx, salesP, m, map[string]any{"tagPrefix": "crm", "apiTokenRef": "CRM_SYNC_TOKEN"}, "m43-nonadmin"); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied for non-admin register, got %v", err)
	}

	// Admin registers customer-sync@1.0.0 -> defaults to DISABLED
	reg, err := svc.Register(ctx, adminP, m, map[string]any{"tagPrefix": "crm", "apiTokenRef": "CRM_SYNC_TOKEN"}, "m43-reg-v1")
	if err != nil {
		t.Fatal(err)
	}
	if reg.Status != "disabled" {
		t.Fatalf("expected newly registered plugin to be disabled, got %s", reg.Status)
	}

	// Invoking a disabled plugin MUST fail closed and write an audit entry
	if _, err := svc.Invoke(ctx, salesP, plugins.InvokeRequest{
		PluginKey: "customer-sync", Version: "1.0.0", Resource: "customers", ActionID: "sync", RequestID: "m43-disabled-call",
	}); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("expected FailedPrecondition for disabled plugin, got %v", err)
	}

	// Enable customer-sync@1.0.0 and invoke as sales -> M4-2 row filter (2 rows) + phone masking + clean env!
	if err := svc.SetStatus(ctx, adminP, "customer-sync", "1.0.0", "enabled", "m43-enable-v1"); err != nil {
		t.Fatal(err)
	}
	res, err := svc.Invoke(ctx, salesP, plugins.InvokeRequest{
		PluginKey: "customer-sync", Version: "1.0.0", Resource: "customers", ActionID: "sync", RequestID: "m43-worker-ok",
	})
	if err != nil {
		t.Fatalf("worker invoke failed: %v", err)
	}
	if res.RecordCount != 2 || res.Output["envClean"] != true {
		t.Fatalf("unexpected worker invoke result: %+v", res)
	}
	phones, _ := res.Output["phones"].([]any)
	for _, rawP := range phones {
		if rawP != "139****0001" && rawP != "139****0002" {
			t.Fatalf("worker received unmasked phone: %v", rawP)
		}
	}

	// Register slow version 1.0.1 -> timeout -> DeadlineExceeded
	slow := m
	slow.Version = "1.0.1"
	slow.TimeoutMs = 250
	if _, err := svc.Register(ctx, adminP, slow, map[string]any{"tagPrefix": "slow", "apiTokenRef": "CRM_SYNC_TOKEN", "simulateDelayMs": 4000}, "m43-reg-slow"); err != nil {
		t.Fatal(err)
	}
	if err := svc.SetStatus(ctx, adminP, "customer-sync", "1.0.1", "enabled", "m43-en-slow"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Invoke(ctx, salesP, plugins.InvokeRequest{
		PluginKey: "customer-sync", Version: "1.0.1", Resource: "customers", ActionID: "sync", RequestID: "m43-worker-timeout",
	}); status.Code(err) != codes.DeadlineExceeded {
		t.Fatalf("expected DeadlineExceeded on slow worker, got %v", err)
	}

	// Disable 1.0.0 -> subsequent invocation immediately blocked
	if err := svc.SetStatus(ctx, adminP, "customer-sync", "1.0.0", "disabled", "m43-disable-v1"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Invoke(ctx, salesP, plugins.InvokeRequest{
		PluginKey: "customer-sync", Version: "1.0.0", Resource: "customers", ActionID: "sync", RequestID: "m43-after-disable",
	}); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("expected FailedPrecondition after disabling plugin, got %v", err)
	}

	// Webhook plugin: HMAC signature + M4-2 masked/row-filtered payload + redirect blocked
	const whSecret = "webhook-signing-secret"
	if err := svc.RegisterWebhookEndpoint(ctx, adminP, "crm_hook", webhookSrv.URL, whSecret, "m43-wh-ep"); err != nil {
		t.Fatal(err)
	}
	whManifest := plugins.Manifest{
		SchemaVersion: "1.0", PluginKey: "crm-notify", Version: "1.0.0", Kind: "webhook",
		DisplayName: "CRM Webhook", EntryPoint: "crm_hook", Capabilities: []string{"read_records", "emit_webhook"},
		TimeoutMs: 3000, ConfigSchema: map[string]plugins.ConfigFieldSpec{},
	}
	if _, err := svc.Register(ctx, adminP, whManifest, map[string]any{}, "m43-reg-wh"); err != nil {
		t.Fatal(err)
	}
	if err := svc.SetStatus(ctx, adminP, "crm-notify", "1.0.0", "enabled", "m43-en-wh"); err != nil {
		t.Fatal(err)
	}
	whRes, err := svc.Invoke(ctx, salesP, plugins.InvokeRequest{
		PluginKey: "crm-notify", Version: "1.0.0", Resource: "customers", ActionID: "notify", RequestID: "m43-wh-ok",
	})
	if err != nil || whRes.RecordCount != 2 {
		t.Fatalf("webhook invoke failed: res=%+v err=%v", whRes, err)
	}
	mac := hmac.New(sha256.New, []byte(whSecret))
	mac.Write(receivedBody)
	if expectedSig := "sha256=" + hex.EncodeToString(mac.Sum(nil)); receivedSig != expectedSig {
		t.Fatalf("expected HMAC %s, got %s", expectedSig, receivedSig)
	}
	if strings.Contains(string(receivedBody), "13900000001") || strings.Contains(string(receivedBody), "paused") {
		t.Fatalf("webhook leaked unmasked phone or out-of-scope row: %s", string(receivedBody))
	}

	// Redirect endpoint MUST be blocked!
	if err := svc.RegisterWebhookEndpoint(ctx, adminP, "redirect_hook", redirectSrv.URL, "", "m43-wh-redir"); err != nil {
		t.Fatal(err)
	}
	redirManifest := whManifest
	redirManifest.PluginKey = "crm-redirect"
	redirManifest.EntryPoint = "redirect_hook"
	if _, err := svc.Register(ctx, adminP, redirManifest, map[string]any{}, "m43-reg-redir"); err != nil {
		t.Fatal(err)
	}
	if err := svc.SetStatus(ctx, adminP, "crm-redirect", "1.0.0", "enabled", "m43-en-redir"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Invoke(ctx, salesP, plugins.InvokeRequest{
		PluginKey: "crm-redirect", Version: "1.0.0", Resource: "customers", ActionID: "notify", RequestID: "m43-wh-redir-call",
	}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected PermissionDenied on webhook redirect, got %v", err)
	}

	// Verify audit trail captured register, enable, disable, ok invoke, disabled invoke, timeout, and webhook!
	var auditCount int
	if err := admin.QueryRow(ctx, `SELECT count(*) FROM forma_sys.sys_audit_logs
		WHERE workspace_id='default' AND request_id IN (
			'm43-reg-v1','m43-disabled-call','m43-enable-v1','m43-worker-ok',
			'm43-worker-timeout','m43-disable-v1','m43-after-disable','m43-wh-ok','m43-wh-redir-call'
		)`).Scan(&auditCount); err != nil || auditCount != 9 {
		t.Fatalf("expected 9 plugin audit logs, got count=%d err=%v", auditCount, err)
	}
}
