package copilotthread

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/aisession"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
	"github.com/forma-ai/forma/services/core-engine/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

func fp(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestCopilotThreadIntegrationM6(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	expect := func(err error, code codes.Code) {
		t.Helper()
		if status.Code(err) != code {
			t.Fatalf("expected %v, got %v", code, err)
		}
	}

	admin := testdb.New(t)
	check(migrations.Run(ctx, admin))
	pc, err := pgxpool.ParseConfig(admin.Config().ConnString())
	check(err)
	pc.ConnConfig.Database = admin.Config().Database
	pc.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		_, err := c.Exec(ctx, "SET ROLE forma_core")
		return err
	}
	db, err := pgxpool.NewWithConfig(ctx, pc)
	check(err)
	defer db.Close()

	const password = "test-only password"
	check(gateway.Bootstrap(ctx, db, "super@m6.test", []byte(password)))
	exec := func(sql string) {
		t.Helper()
		_, err := admin.Exec(ctx, sql)
		check(err)
	}
	// Create user A (reader + ai_query + propose) and user B (other member) in workspace 'default'.
	exec(`INSERT INTO forma_sys.sys_roles (workspace_id, code, name, permissions)
		VALUES ('default', 'm6_user', 'M6 User', ARRAY['app:customers:read','app:customers:ai_query','sys:schema:propose','sys:schema:approve']);
		INSERT INTO forma_sys.sys_users (email, password_hash, display_name)
		SELECT 'alice@m6.test', password_hash, 'Alice' FROM forma_sys.sys_users WHERE email='super@m6.test';
		INSERT INTO forma_sys.sys_users (email, password_hash, display_name)
		SELECT 'bob@m6.test', password_hash, 'Bob' FROM forma_sys.sys_users WHERE email='super@m6.test';
		INSERT INTO forma_sys.sys_user_roles (workspace_id, user_id, role_id)
		SELECT u.workspace_id, u.id, r.id FROM forma_sys.sys_users u
		JOIN forma_sys.sys_roles r ON r.workspace_id=u.workspace_id AND r.code='m6_user'
		WHERE u.email IN ('alice@m6.test', 'bob@m6.test');
		INSERT INTO forma_sys.sys_schemas (resource, display_name, data_schema, view_schema, action_schema)
		VALUES ('customers', '客户管理', '{}', '{}', '{}')`)

	keys := map[string]string{
		"JWT_ED25519_SEED": strings.Repeat("01", 32),
		"CORE_BFF_KEY":     strings.Repeat("02", 32),
		"CORE_AI_KEY":      strings.Repeat("03", 32),
	}
	cfg, err := gateway.LoadConfig(func(k string) string { return keys[k] })
	check(err)
	auth := gateway.New(db, cfg)
	lis := bufconn.Listen(1 << 20)
	srv := grpc.NewServer(grpc.UnaryInterceptor(auth.Unary))
	pb.RegisterAuthServiceServer(srv, auth)
	pb.RegisterAiSessionServiceServer(srv, aisession.New(db))
	threadSrv := New(db)
	pb.RegisterCopilotThreadServiceServer(srv, threadSrv)
	go func() { _ = srv.Serve(lis) }()
	t.Cleanup(srv.Stop)

	conn, err := grpc.NewClient("passthrough:///bufnet",
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return lis.Dial() }),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	check(err)
	t.Cleanup(func() { _ = conn.Close() })

	authClient := pb.NewAuthServiceClient(conn)
	sessClient := pb.NewAiSessionServiceClient(conn)
	threads := pb.NewCopilotThreadServiceClient(conn)

	bffCtx := func(token string) context.Context {
		md := metadata.Pairs("x-forma-service", "bff", "x-forma-service-key", keys["CORE_BFF_KEY"], "x-request-id", "m6-req-0001")
		if token != "" {
			md.Append("authorization", "Bearer "+token)
		}
		return metadata.NewOutgoingContext(ctx, md)
	}
	login := func(email string) context.Context {
		res, err := authClient.Login(bffCtx(""), &pb.LoginRequest{Email: email, Password: password})
		check(err)
		return bffCtx(res.AccessToken)
	}
	delegateAI := func(humanCtx context.Context, scope string) context.Context {
		d, err := authClient.IssueDelegation(humanCtx, &pb.IssueDelegationRequest{Scope: scope})
		check(err)
		return metadata.NewOutgoingContext(ctx, metadata.Pairs(
			"x-forma-service", "ai", "x-forma-service-key", keys["CORE_AI_KEY"],
			"authorization", "Bearer "+d.AccessToken, "x-request-id", "m6-ai-0001",
		))
	}

	alice := login("alice@m6.test")
	bob := login("bob@m6.test")
	superAdmin := login("super@m6.test")
	aiRoute := delegateAI(alice, "route")

	// AI delegation MUST NEVER access CopilotThreadService!
	_, err = threads.ListCopilotThreads(aiRoute, &pb.ListCopilotThreadsRequest{})
	expect(err, codes.PermissionDenied)

	// 1. Begin first turn without thread_id creates thread lazily + idempotency dedup & 409 conflict (H05).
	sessA, err := sessClient.CreateSession(aiRoute, &pb.CreateSessionRequest{})
	check(err)
	beg1, err := threads.BeginCopilotTurn(alice, &pb.BeginCopilotTurnRequest{
		TurnKey:     "turn-alice-0001",
		Fingerprint: fp("q1"),
		UserContent: "按客户状态统计人数，联系 13900001111",
		SessionId:   sessA.Session.SessionId,
	})
	check(err)
	if beg1.Deduplicated || beg1.Thread.ThreadId == "" || beg1.Turn.Seq != 1 {
		t.Fatalf("unexpected begin1: %+v", beg1)
	}
	if strings.Contains(beg1.Turn.UserContent, "13900001111") {
		t.Fatalf("PII not scrubbed: %s", beg1.Turn.UserContent)
	}
	tid := beg1.Thread.ThreadId

	// Replay with identical key + fingerprint -> deduplicated, no extra turn!
	begDup, err := threads.BeginCopilotTurn(alice, &pb.BeginCopilotTurnRequest{
		ThreadId:    tid,
		TurnKey:     "turn-alice-0001",
		Fingerprint: fp("q1"),
		UserContent: "按客户状态统计人数",
	})
	check(err)
	if !begDup.Deduplicated || begDup.Turn.TurnId != beg1.Turn.TurnId {
		t.Fatalf("expected deduplicated turn, got %+v", begDup)
	}
	// Replay with same key + different fingerprint -> ALREADY_EXISTS (409)!
	_, err = threads.BeginCopilotTurn(alice, &pb.BeginCopilotTurnRequest{
		ThreadId:    tid,
		TurnKey:     "turn-alice-0001",
		Fingerprint: fp("different-question"),
		UserContent: "不同问题",
	})
	expect(err, codes.AlreadyExists)

	// Complete turn 1 with sensitivity flags & events.
	comp1, err := threads.CompleteCopilotTurn(alice, &pb.CompleteCopilotTurnRequest{
		ThreadId:             tid,
		TurnKey:              "turn-alice-0001",
		Status:               "done",
		Intent:               "query",
		Resource:             "customers",
		ResourceRevision:     1,
		AssistantContent:     "共统计 2 组客户状态",
		QuerySpecJson:        []byte(`{"resource":"customers","revision":1,"question":"按客户状态统计人数","queriedAt":"2026-12-25T10:00:00Z","sensitiveFields":[]}`),
		SensitivityFlagsJson: []byte(`{"resource":"customers","fields":["status"],"containsSensitiveQuery":true}`),
		EventsJson:           []byte(`[{"event":"done","data":{"status":"done"}}]`),
	})
	check(err)
	if comp1.Turn.Status != "done" || comp1.Thread.LastResource != "customers" {
		t.Fatalf("unexpected complete1: %+v", comp1)
	}

	// 2. H04: Bob AND SuperAdmin CANNOT read, list, update, recover, or delete Alice's thread!
	for _, intruder := range []context.Context{bob, superAdmin} {
		listRes, err := threads.ListCopilotThreads(intruder, &pb.ListCopilotThreadsRequest{})
		check(err)
		for _, item := range listRes.Threads {
			if item.ThreadId == tid {
				t.Fatal("intruder saw Alice's thread in list")
			}
		}
		_, err = threads.GetCopilotThread(intruder, &pb.GetCopilotThreadRequest{ThreadId: tid})
		expect(err, codes.NotFound)
		_, err = threads.ListCopilotTurns(intruder, &pb.ListCopilotTurnsRequest{ThreadId: tid})
		expect(err, codes.NotFound)
		_, err = threads.GetCopilotTurn(intruder, &pb.GetCopilotTurnRequest{ThreadId: tid, TurnKey: "turn-alice-0001"})
		expect(err, codes.NotFound)
		_, err = threads.DeleteCopilotThread(intruder, &pb.DeleteCopilotThreadRequest{ThreadId: tid})
		expect(err, codes.NotFound)
	}

	// 3. Rename with optimistic locking (version conflict returns Aborted).
	manualTitle := "客户状态统计分析"
	upd, err := threads.UpdateCopilotThread(alice, &pb.UpdateCopilotThreadRequest{
		ThreadId:        tid,
		ExpectedVersion: comp1.Thread.Version,
		Title:           &manualTitle,
	})
	check(err)
	if upd.Thread.Title != manualTitle || upd.Thread.TitleSource != "manual" || upd.Thread.Version != comp1.Thread.Version+1 {
		t.Fatalf("unexpected rename: %+v", upd.Thread)
	}
	_, err = threads.UpdateCopilotThread(alice, &pb.UpdateCopilotThreadRequest{
		ThreadId:        tid,
		ExpectedVersion: comp1.Thread.Version, // stale version
		Title:           &manualTitle,
	})
	expect(err, codes.Aborted)

	// 4. H03: Expire execution session (>24h), run cleanup -> long-term thread survives & can bind new session!
	exec(fmt.Sprintf(`UPDATE forma_sys.sys_ai_sessions SET expires_at = now() - interval '25 hours' WHERE id = '%s'`, sessA.Session.SessionId))
	cleanRes, err := threadSrv.CleanupBatch(ctx, 100)
	check(err)
	if cleanRes.ExpiredSessionsDeleted != 1 {
		t.Fatalf("expected 1 expired execution session deleted, got %+v", cleanRes)
	}
	gotAfterCleanup, err := threads.GetCopilotThread(alice, &pb.GetCopilotThreadRequest{ThreadId: tid})
	check(err)
	if gotAfterCleanup.Thread.CurrentSessionId != "" {
		t.Fatalf("expected empty current_session_id after session expiry cleanup, got %s", gotAfterCleanup.Thread.CurrentSessionId)
	}
	sessB, err := sessClient.CreateSession(aiRoute, &pb.CreateSessionRequest{})
	check(err)
	bound, err := threads.BindCopilotSession(alice, &pb.BindCopilotSessionRequest{
		ThreadId:  tid,
		SessionId: sessB.Session.SessionId,
	})
	check(err)
	if bound.Thread.CurrentSessionId != sessB.Session.SessionId {
		t.Fatalf("expected bound session %s, got %s", sessB.Session.SessionId, bound.Thread.CurrentSessionId)
	}

	// 5. H06: Revoke app:customers:ai_query -> ListCopilotTurns & GetCopilotContext immediately redact/exclude!
	ctxBefore, err := threads.GetCopilotContext(alice, &pb.GetCopilotContextRequest{ThreadId: tid, MaxMessages: 12})
	check(err)
	if len(ctxBefore.Messages) != 2 {
		t.Fatalf("expected 2 context messages before revocation, got %d", len(ctxBefore.Messages))
	}
	exec(`UPDATE forma_sys.sys_roles SET permissions = ARRAY['app:customers:read','sys:schema:propose'] WHERE code = 'm6_user'`)
	turnsAfterRevoke, err := threads.ListCopilotTurns(alice, &pb.ListCopilotTurnsRequest{ThreadId: tid})
	check(err)
	if len(turnsAfterRevoke.Turns) != 1 || !turnsAfterRevoke.Turns[0].Redacted || turnsAfterRevoke.Turns[0].AssistantContent != RedactedMessage {
		t.Fatalf("expected redacted turn after revoking ai_query, got %+v", turnsAfterRevoke.Turns)
	}
	ctxAfterRevoke, err := threads.GetCopilotContext(alice, &pb.GetCopilotContextRequest{ThreadId: tid, MaxMessages: 12})
	check(err)
	if len(ctxAfterRevoke.Messages) != 0 {
		t.Fatalf("expected 0 context messages after revoking ai_query, got %+v", ctxAfterRevoke.Messages)
	}

	// 6. H02: Pagination over 11 threads returns all without duplication or drops.
	for i := range 10 {
		_, err := threads.CreateCopilotThread(alice, &pb.CreateCopilotThreadRequest{
			Title: fmt.Sprintf("会话-%02d", i+1),
		})
		check(err)
	}
	seen := map[string]bool{}
	cursor := ""
	for {
		page, err := threads.ListCopilotThreads(alice, &pb.ListCopilotThreadsRequest{Limit: 4, Cursor: cursor})
		check(err)
		for _, item := range page.Threads {
			if seen[item.ThreadId] {
				t.Fatalf("duplicate thread in pagination: %s", item.ThreadId)
			}
			seen[item.ThreadId] = true
		}
		if page.NextCursor == "" {
			break
		}
		cursor = page.NextCursor
	}
	if len(seen) != 11 {
		t.Fatalf("expected 11 paginated threads, got %d", len(seen))
	}

	// 7. H09: Delete thread -> immediately unreadable, late CompleteCopilotTurn rejected, purge removes rows!
	delRes, err := threads.DeleteCopilotThread(alice, &pb.DeleteCopilotThreadRequest{ThreadId: tid})
	check(err)
	if !delRes.Deleted {
		t.Fatal("expected deleted=true")
	}
	_, err = threads.GetCopilotThread(alice, &pb.GetCopilotThreadRequest{ThreadId: tid})
	expect(err, codes.NotFound)
	_, err = threads.CompleteCopilotTurn(alice, &pb.CompleteCopilotTurnRequest{
		ThreadId: tid, TurnKey: "turn-alice-0001", Status: "done", AssistantContent: "late write",
	})
	expect(err, codes.NotFound)
	purgeRes, err := threadSrv.CleanupBatch(ctx, 100)
	check(err)
	if purgeRes.TombstonesPurged < 1 {
		t.Fatalf("expected tombstone purged, got %+v", purgeRes)
	}

	// 8. M6-07 (H11): Authorized body search, pin/unpin, archive/restore, and retention policy cap.
	exec(`UPDATE forma_sys.sys_roles SET permissions = ARRAY['app:customers:read','app:customers:ai_query','sys:schema:propose','sys:schema:approve'] WHERE code = 'm6_user'`)
	longThread, err := threads.CreateCopilotThread(alice, &pb.CreateCopilotThreadRequest{Title: "长期业务分析"})
	check(err)
	ltid := longThread.Thread.ThreadId
	for i := 1; i <= 8; i++ {
		tk := fmt.Sprintf("turn-long-%04d", i)
		_, err := threads.BeginCopilotTurn(alice, &pb.BeginCopilotTurnRequest{
			ThreadId:    ltid,
			TurnKey:     tk,
			Fingerprint: fp(tk),
			UserContent: fmt.Sprintf("第%d轮客户分析关键词UNIQUE_%d", i, i),
		})
		check(err)
		_, err = threads.CompleteCopilotTurn(alice, &pb.CompleteCopilotTurnRequest{
			ThreadId:             ltid,
			TurnKey:              tk,
			Status:               "done",
			Intent:               "query",
			Resource:             "customers",
			ResourceRevision:     1,
			AssistantContent:     fmt.Sprintf("第%d轮统计结果OK_%d", i, i),
			SensitivityFlagsJson: []byte(`{"resource":"customers","fields":["status"],"containsSensitiveQuery":false}`),
		})
		check(err)
	}
	// Body search finds turn content when authorized.
	searchOK, err := threads.ListCopilotThreads(alice, &pb.ListCopilotThreadsRequest{Query: "UNIQUE_2"})
	check(err)
	if len(searchOK.Threads) != 1 || searchOK.Threads[0].ThreadId != ltid {
		t.Fatalf("expected body search hit for UNIQUE_2, got %+v", searchOK.Threads)
	}
	// Pin, archive, restore, and retention policy update (admin-only for updates).
	pinTrue := true
	pinnedRes, err := threads.UpdateCopilotThread(alice, &pb.UpdateCopilotThreadRequest{
		ThreadId: ltid, ExpectedVersion: longThread.Thread.Version, Pinned: &pinTrue,
	})
	check(err)
	if !pinnedRes.Thread.Pinned {
		t.Fatal("expected thread pinned")
	}
	archived := "archived"
	archRes, err := threads.UpdateCopilotThread(alice, &pb.UpdateCopilotThreadRequest{
		ThreadId: ltid, ExpectedVersion: pinnedRes.Thread.Version, Status: &archived,
	})
	check(err)
	if archRes.Thread.Status != "archived" {
		t.Fatal("expected thread archived")
	}
	active := "active"
	restRes, err := threads.UpdateCopilotThread(alice, &pb.UpdateCopilotThreadRequest{
		ThreadId: ltid, ExpectedVersion: archRes.Thread.Version, Status: &active,
	})
	check(err)
	if restRes.Thread.Status != "active" {
		t.Fatal("expected thread restored to active")
	}
	// Non-admin Alice cannot update retention policy; superAdmin can.
	_, err = threads.UpdateCopilotRetentionPolicy(alice, &pb.UpdateCopilotRetentionPolicyRequest{
		NormalRetentionDays: 30, ArchiveRetentionDays: 60, EnterpriseMaxDays: 90,
	})
	expect(err, codes.PermissionDenied)
	polRes, err := threads.UpdateCopilotRetentionPolicy(superAdmin, &pb.UpdateCopilotRetentionPolicyRequest{
		NormalRetentionDays: 30, ArchiveRetentionDays: 60, EnterpriseMaxDays: 90,
	})
	check(err)
	if polRes.Policy.EnterpriseMaxDays != 90 {
		t.Fatalf("expected enterprise max 90, got %+v", polRes.Policy)
	}

	// 9. M6-08 (H13): Long-session summary generation, cache hit, schema-revision invalidation & revocation invalidation!
	ctxFirst, err := threads.GetCopilotContext(alice, &pb.GetCopilotContextRequest{ThreadId: ltid, MaxMessages: 12})
	check(err)
	if !ctxFirst.SummaryRebuilt || !strings.Contains(ctxFirst.SummaryText, "UNIQUE_1") || len(ctxFirst.SummarySourceSeqs) != 2 || ctxFirst.ContextChars <= 0 {
		t.Fatalf("expected rebuilt summary for turns 1-2, got %+v", ctxFirst)
	}
	ctxCached, err := threads.GetCopilotContext(alice, &pb.GetCopilotContextRequest{ThreadId: ltid, MaxMessages: 12})
	check(err)
	if ctxCached.SummaryRebuilt || ctxCached.SummaryText != ctxFirst.SummaryText {
		t.Fatalf("expected cached summary reuse, got rebuilt=%v", ctxCached.SummaryRebuilt)
	}
	// Bump schema revision -> cached summary MUST invalidate & rebuild!
	exec(`UPDATE forma_sys.sys_schemas SET current_revision = 2 WHERE resource = 'customers'`)
	ctxRevBump, err := threads.GetCopilotContext(alice, &pb.GetCopilotContextRequest{ThreadId: ltid, MaxMessages: 12})
	check(err)
	if !ctxRevBump.SummaryRebuilt {
		t.Fatal("expected summary rebuild after schema revision change")
	}
	// Revoke ai_query -> body search MUST NOT match revoked turns & summary MUST clear!
	exec(`UPDATE forma_sys.sys_roles SET permissions = ARRAY['app:customers:read'] WHERE code = 'm6_user'`)
	searchRevoked, err := threads.ListCopilotThreads(alice, &pb.ListCopilotThreadsRequest{Query: "UNIQUE_2"})
	check(err)
	if len(searchRevoked.Threads) != 0 {
		t.Fatalf("revoked turn leaked via search: %+v", searchRevoked.Threads)
	}
	ctxRevoked, err := threads.GetCopilotContext(alice, &pb.GetCopilotContextRequest{ThreadId: ltid, MaxMessages: 12})
	check(err)
	if ctxRevoked.SummaryText != "" || len(ctxRevoked.Messages) != 0 {
		t.Fatalf("revoked summary/context leaked: summary=%q msgs=%d", ctxRevoked.SummaryText, len(ctxRevoked.Messages))
	}
}
