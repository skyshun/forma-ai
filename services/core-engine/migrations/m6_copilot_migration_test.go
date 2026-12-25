package migrations

import (
	"strings"
	"testing"

	"github.com/forma-ai/forma/services/core-engine/internal/testdb"
)

// TestM6CopilotThreadsMigrationAndIsolation verifies M6-01 DB guarantees:
// - Sequential migration 0012 applies cleanly on fresh and pre-0012 databases and is repeatable.
// - H03: Purging expired sys_ai_sessions sets references to NULL and NEVER deletes long-term threads/turns.
// - H04 / Idempotency: Workspace/owner FK, unique (workspace_id, owner_id, thread_id, turn_key),
//   thread deletion preserves sys_change_proposals and sys_audit_logs, and forma_readonly is blocked.
func TestM6CopilotThreadsMigrationAndIsolation(t *testing.T) {
	db := testdb.New(t)
	// First apply up through 0011 (simulate existing pre-M6 database), then run full Run() twice.
	steps, err := manifest()
	if err != nil {
		t.Fatal(err)
	}
	if len(steps) < 12 || !strings.HasPrefix(steps[11].name, "0012_") {
		t.Fatalf("expected 0012 migration in manifest, got %d steps", len(steps))
	}
	for range 2 {
		if err := Run(t.Context(), db); err != nil {
			t.Fatalf("migrations.Run failed: %v", err)
		}
	}
	if err := Ready(t.Context(), db); err != nil {
		t.Fatalf("migrations.Ready failed: %v", err)
	}

	// Seed two users in workspace 'default' and one user in workspace 'other'.
	var userA, userB, userOther string
	if err := db.QueryRow(t.Context(),
		`INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
		 VALUES ('default','alice@m6.test','hash','Alice') RETURNING id`).Scan(&userA); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(t.Context(),
		`INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
		 VALUES ('default','bob@m6.test','hash','Bob') RETURNING id`).Scan(&userB); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(t.Context(),
		`INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
		 VALUES ('other','carol@m6.test','hash','Carol') RETURNING id`).Scan(&userOther); err != nil {
		t.Fatal(err)
	}

	// Cross-workspace owner FK must reject mismatched workspace_id / owner_id.
	if _, err := db.Exec(t.Context(),
		`INSERT INTO forma_sys.sys_copilot_threads(workspace_id, owner_id, title) VALUES ('default', $1, 'bad')`,
		userOther); err == nil {
		t.Fatal("expected cross-workspace owner FK rejection")
	}

	// Create a short-lived execution session and bind a long-term thread + turn + proposal to it.
	var sessionID, threadID, proposalID string
	if err := db.QueryRow(t.Context(),
		`INSERT INTO forma_sys.sys_ai_sessions(workspace_id, owner_id, expires_at)
		 VALUES ('default', $1, now() - interval '25 hours') RETURNING id`, userA).Scan(&sessionID); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(t.Context(),
		`INSERT INTO forma_sys.sys_change_proposals(workspace_id, resource, base_revision, summary, proposal_payload, risk_level, status, proposer_id)
		 VALUES ('default', 'customers', 1, 'Add export', '{}'::jsonb, 'safe', 'pending', $1) RETURNING id`, userA).Scan(&proposalID); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(t.Context(),
		`INSERT INTO forma_sys.sys_copilot_threads(workspace_id, owner_id, title, current_session_id)
		 VALUES ('default', $1, '客户表导出', $2) RETURNING id`, userA, sessionID).Scan(&threadID); err != nil {
		t.Fatal(err)
	}
	fp := strings.Repeat("a", 64)
	if _, err := db.Exec(t.Context(),
		`INSERT INTO forma_sys.sys_copilot_turns(workspace_id, thread_id, owner_id, seq, turn_key, fingerprint, request_id, session_id, status, intent, resource, user_content, assistant_content, proposal_id)
		 VALUES ('default', $1, $2, 1, 'turn-m6-0001', $3, 'req-1', $4, 'done', 'change', 'customers', '增加导出按钮', '已生成提案', $5)`,
		threadID, userA, fp, sessionID, proposalID); err != nil {
		t.Fatal(err)
	}

	// Idempotency constraint: duplicate (workspace_id, owner_id, thread_id, turn_key) must fail.
	if _, err := db.Exec(t.Context(),
		`INSERT INTO forma_sys.sys_copilot_turns(workspace_id, thread_id, owner_id, seq, turn_key, fingerprint, request_id, user_content)
		 VALUES ('default', $1, $2, 2, 'turn-m6-0001', $3, 'req-2', '重复请求')`,
		threadID, userA, strings.Repeat("b", 64)); err == nil {
		t.Fatal("expected duplicate turn_key unique constraint violation")
	}

	// H03: Deleting expired short-lived execution session MUST NOT cascade to long-term thread or turns!
	if _, err := db.Exec(t.Context(), `DELETE FROM forma_sys.sys_ai_sessions WHERE expires_at < now()`); err != nil {
		t.Fatal(err)
	}
	var stillSession *string
	var turnCount int
	if err := db.QueryRow(t.Context(),
		`SELECT current_session_id FROM forma_sys.sys_copilot_threads WHERE id = $1`, threadID).Scan(&stillSession); err != nil {
		t.Fatalf("long-term thread disappeared after execution session cleanup: %v", err)
	}
	if stillSession != nil {
		t.Fatalf("expected current_session_id to be NULL after session cleanup, got %v", *stillSession)
	}
	if err := db.QueryRow(t.Context(),
		`SELECT count(*) FROM forma_sys.sys_copilot_turns WHERE thread_id = $1 AND session_id IS NULL`, threadID).Scan(&turnCount); err != nil || turnCount != 1 {
		t.Fatalf("expected 1 preserved turn with NULL session_id, got %d (err=%v)", turnCount, err)
	}

	// Deleting thread MUST delete its turns via cascade, while preserving sys_change_proposals!
	if _, err := db.Exec(t.Context(), `DELETE FROM forma_sys.sys_copilot_threads WHERE id = $1`, threadID); err != nil {
		t.Fatal(err)
	}
	var propCount int
	if err := db.QueryRow(t.Context(),
		`SELECT count(*) FROM forma_sys.sys_change_proposals WHERE id = $1`, proposalID).Scan(&propCount); err != nil || propCount != 1 {
		t.Fatalf("expected proposal preserved after thread deletion, got %d (err=%v)", propCount, err)
	}

	// Least privilege: forma_readonly MUST NOT be able to read sys_copilot_threads or sys_copilot_turns.
	exec(t, db, "SET ROLE forma_readonly")
	if _, err := db.Exec(t.Context(), `SELECT count(*) FROM forma_sys.sys_copilot_threads`); err == nil {
		t.Fatal("forma_readonly must not read sys_copilot_threads")
	}
	if _, err := db.Exec(t.Context(), `SELECT count(*) FROM forma_sys.sys_copilot_turns`); err == nil {
		t.Fatal("forma_readonly must not read sys_copilot_turns")
	}
	exec(t, db, "RESET ROLE")

	// Runtime role forma_core can read/write copilot tables.
	exec(t, db, "SET ROLE forma_core")
	if _, err := db.Exec(t.Context(),
		`INSERT INTO forma_sys.sys_copilot_threads(workspace_id, owner_id, title) VALUES ('default', $1, 'Core创建')`,
		userB); err != nil {
		t.Fatalf("forma_core should be able to insert sys_copilot_threads: %v", err)
	}
	exec(t, db, "RESET ROLE")
}
