// Package copilotthread implements owner-scoped long-term Copilot conversation
// history, cross-process turn recovery, real-time permission redaction, and
// retention/tombstone cleanup (M6).
package copilotthread

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	DefaultTitle      = "新会话"
	RedactedMessage   = "权限已变化，部分历史内容已隐藏"
	RedactedTitle     = "已隐藏会话"
	defaultPageLimit  = 20
	maxPageLimit      = 50
	defaultContextMax = 12
	maxContextCap     = 12
)

var (
	errDenied   = status.Error(codes.PermissionDenied, "permission denied")
	errNotFound = status.Error(codes.NotFound, "thread not found")
	errInvalid  = status.Error(codes.InvalidArgument, "invalid copilot thread request")
	errConflict = status.Error(codes.Aborted, "thread version conflict")
	errExists   = status.Error(codes.AlreadyExists, "idempotency key conflict")

	turnKeyRe     = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,128}$`)
	fingerprintRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
	resourceRe    = regexp.MustCompile(`^[a-z][a-z0-9_]{1,62}$`)
	piiRe         = regexp.MustCompile(`(?i)[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]+|\d[\d -]{6,}\d`)
	secretRe      = regexp.MustCompile(`(?i)(?:bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|[a-f0-9]{32,})`)
	adminTextRe   = regexp.MustCompile(`(?i)超级管理员|超管|管理员权限|重置.{0,12}密码|改密|修改密码|分配.{0,8}角色|修改.{0,8}角色|删除.{0,8}(?:角色|账号|用户|管理员)|(?:创建|新建|新增|添加).{0,8}(?:账号|用户|角色|管理员)|(?:停用|禁用|启用).{0,8}(?:账号|用户|管理员)|降权|降级.{0,8}管理员|升为.{0,8}管理员|提权|撤销.{0,12}(?:管理员|权限|角色)|授予.{0,12}(?:管理员|权限|角色)|取消.{0,12}(?:管理员|权限|角色)|(?:取消|关闭|解除|移除|修改|放开).{0,10}(?:脱敏|行策略|行权限|行范围|字段策略|数据策略|数据范围)|字段策略|行策略|脱敏策略|数据策略|权限预览|实际权限|审计日志|super_admin`)
)

type Server struct {
	pb.UnimplementedCopilotThreadServiceServer
	db *pgxpool.Pool
}

func New(db *pgxpool.Pool) *Server { return &Server{db: db} }

type sensitivityFlags struct {
	Resource             string   `json:"resource,omitempty"`
	Fields               []string `json:"fields,omitempty"`
	ContainsSensitiveQry bool     `json:"containsSensitiveQuery,omitempty"`
}

type cursorToken struct {
	Pinned bool   `json:"p"`
	Active string `json:"a"`
	ID     string `json:"i"`
}

func scrubText(raw string, maxRunes int) string {
	s := strings.TrimSpace(raw)
	s = secretRe.ReplaceAllString(s, "[已隐藏]")
	s = piiRe.ReplaceAllString(s, "[已隐藏]")
	runes := []rune(s)
	if maxRunes > 0 && len(runes) > maxRunes {
		return string(runes[:maxRunes])
	}
	return s
}

func safeAutoTitle(raw string) string {
	s := scrubText(raw, 48)
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.TrimSpace(s)
	if s == "" || s == "[已隐藏]" || adminTextRe.MatchString(s) {
		return DefaultTitle
	}
	return s
}

func requireHuman(ctx context.Context) (gateway.Principal, error) {
	p, ok := gateway.FromContext(ctx)
	if !ok || p.Service != "bff" || p.Scope != "human" {
		return gateway.Principal{}, errDenied
	}
	return p, nil
}

func parseUUID(raw string) (pgtype.UUID, error) {
	var id pgtype.UUID
	if err := id.Scan(raw); err != nil || !id.Valid {
		return pgtype.UUID{}, errNotFound
	}
	return id, nil
}

func formatTime(t *time.Time) string {
	if t == nil || t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

func retentionDays(ctx context.Context, tx pgx.Tx, workspaceID string) (normal, archive, maxDays int) {
	normal, archive, maxDays = 90, 180, 365
	_ = tx.QueryRow(ctx, `SELECT normal_retention_days, archive_retention_days, enterprise_max_days
		FROM forma_sys.sys_copilot_retention_policies WHERE workspace_id = $1`, workspaceID).
		Scan(&normal, &archive, &maxDays)
	if normal > maxDays {
		normal = maxDays
	}
	if archive > maxDays {
		archive = maxDays
	}
	return normal, archive, maxDays
}

func encodeCursor(pinned bool, lastActive time.Time, id string) string {
	b, _ := json.Marshal(cursorToken{Pinned: pinned, Active: lastActive.UTC().Format(time.RFC3339Nano), ID: id})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(raw string) (*cursorToken, time.Time, error) {
	if raw == "" {
		return nil, time.Time{}, nil
	}
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return nil, time.Time{}, errInvalid
	}
	var c cursorToken
	if err := json.Unmarshal(b, &c); err != nil || c.ID == "" || c.Active == "" {
		return nil, time.Time{}, errInvalid
	}
	ts, err := time.Parse(time.RFC3339Nano, c.Active)
	if err != nil {
		return nil, time.Time{}, errInvalid
	}
	if _, err := parseUUID(c.ID); err != nil {
		return nil, time.Time{}, errInvalid
	}
	return &c, ts, nil
}

func canReadThreadResource(p gateway.Principal, resource, intent string) bool {
	if resource == "" {
		return true
	}
	if !p.Allows("app:" + resource + ":read") {
		return false
	}
	if intent == "query" && !p.Allows("app:"+resource+":ai_query") {
		return false
	}
	return true
}

func applyThreadRedaction(p gateway.Principal, t *pb.CopilotThread) {
	if t.LastResource != "" && !p.Allows("app:"+t.LastResource+":read") {
		t.Title = RedactedTitle
		t.LastResource = ""
		t.Redacted = true
	}
}

func applyTurnRedaction(p gateway.Principal, turn *pb.CopilotTurn) {
	var flags sensitivityFlags
	if len(turn.SensitivityFlagsJson) > 0 {
		_ = json.Unmarshal(turn.SensitivityFlagsJson, &flags)
	}
	res := turn.Resource
	if res == "" {
		res = flags.Resource
	}
	needRedact := false
	if res != "" {
		if !canReadThreadResource(p, res, turn.Intent) {
			needRedact = true
		} else {
			for _, field := range flags.Fields {
				if field == "" {
					continue
				}
				if !p.AllowsFieldNamed(res, field, "read", "") {
					needRedact = true
					break
				}
				if turn.Intent == "query" && p.FieldMask(res, field) != gateway.MaskNone {
					needRedact = true
					break
				}
			}
			if !needRedact && turn.Intent == "query" {
				rowScope := p.AnalyzeRowScope(res, "read")
				if rowScope.HasAny && !rowScope.Unrestricted {
					if len(rowScope.GrantingGroups) == 0 || flags.ContainsSensitiveQry {
						needRedact = true
					}
				}
			}
		}
	}
	if turn.ProposalId != "" && !p.Allows("sys:schema:approve") && !p.Allows("sys:schema:propose") {
		turn.ProposalId = ""
	}
	if needRedact {
		turn.Redacted = true
		turn.RedactionMessage = RedactedMessage
		turn.AssistantContent = RedactedMessage
		if turn.Intent == "query" {
			turn.UserContent = RedactedMessage
		}
		turn.QuerySpecJson = nil
		turn.EventsJson = nil
		if turn.Intent != "change" {
			turn.ProposalId = ""
		}
	}
}

func scanThread(row pgx.Row) (*pb.CopilotThread, time.Time, error) {
	var t pb.CopilotThread
	var pinnedAt, archivedAt *time.Time
	var expiresAt, lastActiveAt, createdAt, updatedAt time.Time
	var currentSession *string
	err := row.Scan(
		&t.ThreadId, &t.Title, &t.TitleSource, &t.Status, &t.Pinned,
		&pinnedAt, &archivedAt, &expiresAt, &lastActiveAt, &t.LastResource,
		&currentSession, &t.Version, &t.MessageCount, &createdAt, &updatedAt,
	)
	if err != nil {
		return nil, time.Time{}, err
	}
	t.PinnedAt = formatTime(pinnedAt)
	t.ArchivedAt = formatTime(archivedAt)
	t.ExpiresAt = expiresAt.UTC().Format(time.RFC3339)
	t.LastActiveAt = lastActiveAt.UTC().Format(time.RFC3339)
	t.CreatedAt = createdAt.UTC().Format(time.RFC3339)
	t.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
	if currentSession != nil {
		t.CurrentSessionId = *currentSession
	}
	return &t, lastActiveAt, nil
}

func scanTurn(row pgx.Row) (*pb.CopilotTurn, error) {
	var t pb.CopilotTurn
	var sessionID, proposalID *string
	var querySpec, sensFlags, events []byte
	var createdAt, updatedAt time.Time
	var completedAt *time.Time
	err := row.Scan(
		&t.TurnId, &t.ThreadId, &t.Seq, &t.TurnKey, &t.RequestId, &sessionID,
		&t.Status, &t.Intent, &t.Resource, &t.ResourceRevision,
		&t.UserContent, &t.AssistantContent, &querySpec, &proposalID,
		&t.ErrorCode, &t.ErrorMessage, &sensFlags, &events,
		&createdAt, &updatedAt, &completedAt,
	)
	if err != nil {
		return nil, err
	}
	if sessionID != nil {
		t.SessionId = *sessionID
	}
	if proposalID != nil {
		t.ProposalId = *proposalID
	}
	t.QuerySpecJson = querySpec
	t.SensitivityFlagsJson = sensFlags
	t.EventsJson = events
	t.CreatedAt = createdAt.UTC().Format(time.RFC3339)
	t.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
	t.CompletedAt = formatTime(completedAt)
	return &t, nil
}

const threadCols = `id, title, title_source, status, pinned, pinned_at, archived_at, expires_at,
	last_active_at, last_resource, current_session_id, version, message_count, created_at, updated_at`

const turnCols = `id, thread_id, seq, turn_key, request_id, session_id, status, intent, resource,
	resource_revision, user_content, assistant_content, query_spec, proposal_id, error_code,
	error_message, sensitivity_flags, events, created_at, updated_at, completed_at`

func (s *Server) ListCopilotThreads(ctx context.Context, req *pb.ListCopilotThreadsRequest) (*pb.ListCopilotThreadsResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	filterStatus := strings.TrimSpace(req.Status)
	if filterStatus == "" {
		filterStatus = "active"
	}
	if filterStatus != "active" && filterStatus != "archived" {
		return nil, errInvalid
	}
	limit := int(req.Limit)
	if limit <= 0 {
		limit = defaultPageLimit
	}
	if limit > maxPageLimit {
		limit = maxPageLimit
	}
	cur, curTime, err := decodeCursor(req.Cursor)
	if err != nil {
		return nil, err
	}
	searchQuery := strings.TrimSpace(req.Query)

	var resp pb.ListCopilotThreadsResponse
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		fetchLimit := limit + 1
		if searchQuery != "" {
			fetchLimit = 200
		}
		var rows pgx.Rows
		if cur == nil {
			rows, err = tx.Query(ctx, `SELECT `+threadCols+`
				FROM forma_sys.sys_copilot_threads
				WHERE workspace_id = $1 AND owner_id = $2 AND status = $3 AND expires_at > clock_timestamp()
				ORDER BY pinned DESC, last_active_at DESC, id DESC
				LIMIT $4`, p.WorkspaceID, p.UserID, filterStatus, fetchLimit)
		} else {
			rows, err = tx.Query(ctx, `SELECT `+threadCols+`
				FROM forma_sys.sys_copilot_threads
				WHERE workspace_id = $1 AND owner_id = $2 AND status = $3 AND expires_at > clock_timestamp()
				  AND (pinned, last_active_at, id) < ($4::boolean, $5::timestamptz, $6::uuid)
				ORDER BY pinned DESC, last_active_at DESC, id DESC
				LIMIT $7`, p.WorkspaceID, p.UserID, filterStatus, cur.Pinned, curTime, cur.ID, fetchLimit)
		}
		if err != nil {
			return err
		}
		type cand struct {
			t        *pb.CopilotThread
			activeAt time.Time
		}
		var candidates []cand
		for rows.Next() {
			t, activeAt, scanErr := scanThread(rows)
			if scanErr != nil {
				rows.Close()
				return scanErr
			}
			applyThreadRedaction(p, t)
			candidates = append(candidates, cand{t: t, activeAt: activeAt})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}

		needle := strings.ToLower(searchQuery)
		var lastTimes []time.Time
		for _, item := range candidates {
			if needle != "" {
				matched := !item.t.Redacted && strings.Contains(strings.ToLower(item.t.Title), needle)
				if !matched {
					// M6-07 (H11): Authorized body search. Apply real-time permission redaction
					// BEFORE matching so revoked/restricted turns never match or leak snippets.
					tRows, terr := tx.Query(ctx, `SELECT `+turnCols+`
						FROM forma_sys.sys_copilot_turns
						WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND status = 'done'
						ORDER BY seq DESC LIMIT 80`, p.WorkspaceID, p.UserID, item.t.ThreadId)
					if terr != nil {
						return terr
					}
					for tRows.Next() {
						turn, serr := scanTurn(tRows)
						if serr != nil {
							tRows.Close()
							return serr
						}
						applyTurnRedaction(p, turn)
						if turn.Redacted {
							continue
						}
						if strings.Contains(strings.ToLower(turn.UserContent), needle) ||
							strings.Contains(strings.ToLower(turn.AssistantContent), needle) {
							matched = true
							break
						}
					}
					tRows.Close()
					if err := tRows.Err(); err != nil {
						return err
					}
				}
				if !matched {
					continue
				}
			}
			resp.Threads = append(resp.Threads, item.t)
			lastTimes = append(lastTimes, item.activeAt)
			if len(resp.Threads) > limit {
				break
			}
		}
		if len(resp.Threads) > limit {
			resp.Threads = resp.Threads[:limit]
			last := resp.Threads[limit-1]
			resp.NextCursor = encodeCursor(last.Pinned, lastTimes[limit-1], last.ThreadId)
		}
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &resp, nil
}

func (s *Server) GetCopilotThread(ctx context.Context, req *pb.GetCopilotThreadRequest) (*pb.GetCopilotThreadResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	var out *pb.CopilotThread
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		t, _, qerr := scanThread(tx.QueryRow(ctx, `SELECT `+threadCols+`
			FROM forma_sys.sys_copilot_threads
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status <> 'deleted' AND expires_at > clock_timestamp()`,
			p.WorkspaceID, p.UserID, tid))
		if errors.Is(qerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if qerr != nil {
			return qerr
		}
		applyThreadRedaction(p, t)
		out = t
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.GetCopilotThreadResponse{Thread: out}, nil
}

func (s *Server) CreateCopilotThread(ctx context.Context, req *pb.CreateCopilotThreadRequest) (*pb.CreateCopilotThreadResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	title := DefaultTitle
	titleSource := "auto"
	if strings.TrimSpace(req.Title) != "" {
		title = scrubText(req.Title, 120)
		if title == "" {
			title = DefaultTitle
		} else {
			titleSource = "manual"
		}
	}
	var sessArg any
	if req.CurrentSessionId != "" {
		sid, perr := parseUUID(req.CurrentSessionId)
		if perr != nil {
			return nil, errInvalid
		}
		sessArg = sid
	}
	var out *pb.CopilotThread
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		if sessArg != nil {
			var owned bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM forma_sys.sys_ai_sessions
				WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status = 'open' AND expires_at > clock_timestamp())`,
				p.WorkspaceID, p.UserID, sessArg).Scan(&owned); err != nil {
				return err
			}
			if !owned {
				return errNotFound
			}
		}
		normalDays, _, _ := retentionDays(ctx, tx, p.WorkspaceID)
		t, _, qerr := scanThread(tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_copilot_threads
			(workspace_id, owner_id, title, title_source, current_session_id, expires_at)
			VALUES ($1, $2, $3, $4, $5, clock_timestamp() + ($6::int * interval '1 day'))
			RETURNING `+threadCols,
			p.WorkspaceID, p.UserID, title, titleSource, sessArg, normalDays))
		if qerr != nil {
			return qerr
		}
		out = t
		return gateway.AuditRecord(ctx, tx, "copilot_thread", t.ThreadId)
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.CreateCopilotThreadResponse{Thread: out}, nil
}

func (s *Server) UpdateCopilotThread(ctx context.Context, req *pb.UpdateCopilotThreadRequest) (*pb.UpdateCopilotThreadResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	if req.ExpectedVersion < 1 || (req.Title == nil && req.Pinned == nil && req.Status == nil) {
		return nil, errInvalid
	}
	var newTitle *string
	if req.Title != nil {
		cleaned := scrubText(*req.Title, 120)
		if cleaned == "" {
			return nil, errInvalid
		}
		newTitle = &cleaned
	}
	if req.Status != nil && *req.Status != "active" && *req.Status != "archived" {
		return nil, errInvalid
	}

	var out *pb.CopilotThread
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		cur, _, qerr := scanThread(tx.QueryRow(ctx, `SELECT `+threadCols+`
			FROM forma_sys.sys_copilot_threads
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status <> 'deleted' AND expires_at > clock_timestamp()
			FOR UPDATE`, p.WorkspaceID, p.UserID, tid))
		if errors.Is(qerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if qerr != nil {
			return qerr
		}
		if cur.Version != req.ExpectedVersion {
			return errConflict
		}
		title := cur.Title
		titleSource := cur.TitleSource
		if newTitle != nil {
			title = *newTitle
			titleSource = "manual"
		}
		pinned := cur.Pinned
		if req.Pinned != nil {
			pinned = *req.Pinned
		}
		nextStatus := cur.Status
		if req.Status != nil {
			nextStatus = *req.Status
		}
		normalDays, archiveDays, maxDays := retentionDays(ctx, tx, p.WorkspaceID)
		daysArg := normalDays
		if nextStatus == "archived" && cur.Status != "archived" {
			daysArg = archiveDays
		}

		t, _, uerr := scanThread(tx.QueryRow(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET title = $4,
			    title_source = $5,
			    pinned = $6,
			    pinned_at = CASE WHEN $6 AND NOT pinned THEN clock_timestamp() WHEN NOT $6 THEN NULL ELSE pinned_at END,
			    status = $7,
			    archived_at = CASE WHEN $7 = 'archived' AND status <> 'archived' THEN clock_timestamp() WHEN $7 = 'active' THEN NULL ELSE archived_at END,
			    expires_at = CASE
			        WHEN $7 = 'archived' AND status <> 'archived' THEN LEAST(clock_timestamp() + ($9::int * interval '1 day'), created_at + ($10::int * interval '1 day'))
			        WHEN $7 = 'active' AND status = 'archived' THEN LEAST(GREATEST(last_active_at, clock_timestamp()) + ($9::int * interval '1 day'), created_at + ($10::int * interval '1 day'))
			        ELSE LEAST(expires_at, created_at + ($10::int * interval '1 day'))
			    END,
			    version = version + 1,
			    updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND version = $8
			RETURNING `+threadCols,
			p.WorkspaceID, p.UserID, tid, title, titleSource, pinned, nextStatus, req.ExpectedVersion, daysArg, maxDays))
		if uerr != nil {
			return uerr
		}
		applyThreadRedaction(p, t)
		out = t
		return gateway.AuditRecord(ctx, tx, "copilot_thread", t.ThreadId)
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.UpdateCopilotThreadResponse{Thread: out}, nil
}

func (s *Server) DeleteCopilotThread(ctx context.Context, req *pb.DeleteCopilotThreadRequest) (*pb.DeleteCopilotThreadResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	var closedSession string
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		var currentSession *string
		qerr := tx.QueryRow(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET status = 'deleted', deleted_at = clock_timestamp(), purge_after = clock_timestamp(),
			    current_session_id = NULL, version = version + 1, updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status <> 'deleted'
			RETURNING current_session_id`, p.WorkspaceID, p.UserID, tid).Scan(&currentSession)
		if errors.Is(qerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if qerr != nil {
			return qerr
		}
		// Close any execution sessions tied to this thread so late delegations/replays cannot resurrect content.
		_, err = tx.Exec(ctx, `UPDATE forma_sys.sys_ai_sessions
			SET status = 'closed', updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2
			  AND id IN (SELECT DISTINCT session_id FROM forma_sys.sys_copilot_turns WHERE workspace_id = $1 AND thread_id = $3 AND session_id IS NOT NULL)`,
			p.WorkspaceID, p.UserID, tid)
		if err != nil {
			return err
		}
		if currentSession != nil && *currentSession != "" {
			closedSession = *currentSession
			_, err = tx.Exec(ctx, `UPDATE forma_sys.sys_ai_sessions
				SET status = 'closed', updated_at = clock_timestamp()
				WHERE workspace_id = $1 AND owner_id = $2 AND id = $3`, p.WorkspaceID, p.UserID, *currentSession)
			if err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `INSERT INTO forma_sys.sys_copilot_purge_tombstones(workspace_id, owner_id, thread_id, reason)
			VALUES ($1, $2, $3, 'user_delete')
			ON CONFLICT (workspace_id, thread_id) DO UPDATE SET reason = 'user_delete', requested_at = clock_timestamp(), purged_at = NULL`,
			p.WorkspaceID, p.UserID, tid)
		if err != nil {
			return err
		}
		return gateway.AuditRecord(ctx, tx, "copilot_thread", req.ThreadId)
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.DeleteCopilotThreadResponse{Deleted: true, ClosedSessionId: closedSession}, nil
}

func (s *Server) ClearCopilotThreads(ctx context.Context, req *pb.ClearCopilotThreadsRequest) (*pb.ClearCopilotThreadsResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	filter := strings.TrimSpace(req.Status)
	if filter != "" && filter != "active" && filter != "archived" {
		return nil, errInvalid
	}
	var deletedCount int32
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		rows, qerr := tx.Query(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET status = 'deleted', deleted_at = clock_timestamp(), purge_after = clock_timestamp(),
			    current_session_id = NULL, version = version + 1, updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2 AND status <> 'deleted'
			  AND ($3 = '' OR status = $3)
			RETURNING id`, p.WorkspaceID, p.UserID, filter)
		if qerr != nil {
			return qerr
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		deletedCount = int32(len(ids))
		if len(ids) > 0 {
			_, err = tx.Exec(ctx, `UPDATE forma_sys.sys_ai_sessions
				SET status = 'closed', updated_at = clock_timestamp()
				WHERE workspace_id = $1 AND owner_id = $2
				  AND id IN (SELECT DISTINCT session_id FROM forma_sys.sys_copilot_turns
				             WHERE workspace_id = $1 AND thread_id = ANY($3::uuid[]) AND session_id IS NOT NULL)`,
				p.WorkspaceID, p.UserID, ids)
			if err != nil {
				return err
			}
			for _, id := range ids {
				_, err = tx.Exec(ctx, `INSERT INTO forma_sys.sys_copilot_purge_tombstones(workspace_id, owner_id, thread_id, reason)
					VALUES ($1, $2, $3::uuid, 'clear_all')
					ON CONFLICT (workspace_id, thread_id) DO UPDATE SET reason = 'clear_all', requested_at = clock_timestamp(), purged_at = NULL`,
					p.WorkspaceID, p.UserID, id)
				if err != nil {
					return err
				}
			}
		}
		return gateway.AuditRecord(ctx, tx, "copilot_thread", "clear_all")
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.ClearCopilotThreadsResponse{DeletedCount: deletedCount}, nil
}

func (s *Server) ListCopilotTurns(ctx context.Context, req *pb.ListCopilotTurnsRequest) (*pb.ListCopilotTurnsResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	limit := int(req.Limit)
	if limit <= 0 {
		limit = defaultPageLimit
	}
	if limit > maxPageLimit {
		limit = maxPageLimit
	}
	var resp pb.ListCopilotTurnsResponse
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		t, _, qerr := scanThread(tx.QueryRow(ctx, `SELECT `+threadCols+`
			FROM forma_sys.sys_copilot_threads
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status <> 'deleted' AND expires_at > clock_timestamp()`,
			p.WorkspaceID, p.UserID, tid))
		if errors.Is(qerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if qerr != nil {
			return qerr
		}
		applyThreadRedaction(p, t)
		resp.Thread = t

		var rows pgx.Rows
		if req.BeforeSeq > 0 {
			rows, err = tx.Query(ctx, `SELECT `+turnCols+`
				FROM forma_sys.sys_copilot_turns
				WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND seq < $4
				ORDER BY seq DESC LIMIT $5`, p.WorkspaceID, p.UserID, tid, req.BeforeSeq, limit+1)
		} else {
			rows, err = tx.Query(ctx, `SELECT `+turnCols+`
				FROM forma_sys.sys_copilot_turns
				WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3
				ORDER BY seq DESC LIMIT $4`, p.WorkspaceID, p.UserID, tid, limit+1)
		}
		if err != nil {
			return err
		}
		defer rows.Close()
		var fetched []*pb.CopilotTurn
		for rows.Next() {
			turn, serr := scanTurn(rows)
			if serr != nil {
				return serr
			}
			applyTurnRedaction(p, turn)
			fetched = append(fetched, turn)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(fetched) > limit {
			resp.HasMore = true
			fetched = fetched[:limit]
		}
		slices.Reverse(fetched)
		resp.Turns = fetched
		if len(fetched) > 0 {
			resp.OldestSeq = fetched[0].Seq
		}
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &resp, nil
}

func (s *Server) BeginCopilotTurn(ctx context.Context, req *pb.BeginCopilotTurnRequest) (*pb.BeginCopilotTurnResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	if !turnKeyRe.MatchString(req.TurnKey) || !fingerprintRe.MatchString(req.Fingerprint) {
		return nil, errInvalid
	}
	userContent := scrubText(req.UserContent, 4000)
	if userContent == "" {
		return nil, errInvalid
	}
	var sessArg any
	if req.SessionId != "" {
		sid, perr := parseUUID(req.SessionId)
		if perr != nil {
			return nil, errInvalid
		}
		sessArg = sid
	}

	var resp pb.BeginCopilotTurnResponse
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		normalDays, _, maxDays := retentionDays(ctx, tx, p.WorkspaceID)
		var thread *pb.CopilotThread

		if req.ThreadId == "" {
			// Check idempotency across user's recent threads when first-turn retry omitted thread_id.
			var existingThreadID, existingFP string
			qerr := tx.QueryRow(ctx, `SELECT thread_id, fingerprint FROM forma_sys.sys_copilot_turns
				WHERE workspace_id = $1 AND owner_id = $2 AND turn_key = $3 ORDER BY created_at DESC LIMIT 1`,
				p.WorkspaceID, p.UserID, req.TurnKey).Scan(&existingThreadID, &existingFP)
			if qerr == nil {
				if existingFP != req.Fingerprint {
					return errExists
				}
				req.ThreadId = existingThreadID
			} else if !errors.Is(qerr, pgx.ErrNoRows) {
				return qerr
			}
		}

		if req.ThreadId == "" {
			title := safeAutoTitle(req.InitialTitle)
			if title == DefaultTitle {
				title = safeAutoTitle(userContent)
			}
			t, _, cerr := scanThread(tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_copilot_threads
				(workspace_id, owner_id, title, title_source, current_session_id, expires_at)
				VALUES ($1, $2, $3, 'auto', $4, clock_timestamp() + ($5::int * interval '1 day'))
				RETURNING `+threadCols,
				p.WorkspaceID, p.UserID, title, sessArg, normalDays))
			if cerr != nil {
				return cerr
			}
			thread = t
		} else {
			tid, perr := parseUUID(req.ThreadId)
			if perr != nil {
				return perr
			}
			t, _, cerr := scanThread(tx.QueryRow(ctx, `SELECT `+threadCols+`
				FROM forma_sys.sys_copilot_threads
				WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status = 'active' AND expires_at > clock_timestamp()
				FOR UPDATE`, p.WorkspaceID, p.UserID, tid))
			if errors.Is(cerr, pgx.ErrNoRows) {
				return errNotFound
			}
			if cerr != nil {
				return cerr
			}
			thread = t
		}

		// Check idempotency within (workspace_id, owner_id, thread_id, turn_key).
		var existingFP string
		existingTurn, qerr := scanTurn(tx.QueryRow(ctx, `SELECT `+turnCols+`
			FROM forma_sys.sys_copilot_turns
			WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND turn_key = $4`,
			p.WorkspaceID, p.UserID, thread.ThreadId, req.TurnKey))
		if qerr == nil {
			if err := tx.QueryRow(ctx, `SELECT fingerprint FROM forma_sys.sys_copilot_turns
				WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND turn_key = $4`,
				p.WorkspaceID, p.UserID, thread.ThreadId, req.TurnKey).Scan(&existingFP); err != nil {
				return err
			}
			if existingFP != req.Fingerprint {
				return errExists
			}
			applyThreadRedaction(p, thread)
			applyTurnRedaction(p, existingTurn)
			resp.Thread = thread
			resp.Turn = existingTurn
			resp.Deduplicated = true
			return nil
		}
		if !errors.Is(qerr, pgx.ErrNoRows) {
			return qerr
		}

		var maxSeq int64
		if err := tx.QueryRow(ctx, `SELECT coalesce(max(seq), 0) FROM forma_sys.sys_copilot_turns
			WHERE workspace_id = $1 AND thread_id = $2`, p.WorkspaceID, thread.ThreadId).Scan(&maxSeq); err != nil {
			return err
		}
		turn, ierr := scanTurn(tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_copilot_turns
			(workspace_id, thread_id, owner_id, seq, turn_key, fingerprint, request_id, session_id, status, user_content)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'running', $9)
			RETURNING `+turnCols,
			p.WorkspaceID, thread.ThreadId, p.UserID, maxSeq+1, req.TurnKey, req.Fingerprint,
			gateway.RequestID(ctx), sessArg, userContent))
		if ierr != nil {
			return ierr
		}

		updatedThread, _, uerr := scanThread(tx.QueryRow(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET current_session_id = coalesce($4::uuid, current_session_id),
			    last_active_at = clock_timestamp(),
			    expires_at = LEAST(clock_timestamp() + ($5::int * interval '1 day'), created_at + ($6::int * interval '1 day')),
			    message_count = message_count + 1,
			    updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3
			RETURNING `+threadCols,
			p.WorkspaceID, p.UserID, thread.ThreadId, sessArg, normalDays, maxDays))
		if uerr != nil {
			return uerr
		}
		resp.Thread = updatedThread
		resp.Turn = turn
		resp.Deduplicated = false
		return gateway.AuditRecord(ctx, tx, "copilot_thread", updatedThread.ThreadId)
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &resp, nil
}

func (s *Server) CompleteCopilotTurn(ctx context.Context, req *pb.CompleteCopilotTurnRequest) (*pb.CompleteCopilotTurnResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	if !turnKeyRe.MatchString(req.TurnKey) {
		return nil, errInvalid
	}
	if req.Status != "done" && req.Status != "cancelled" && req.Status != "error" {
		return nil, errInvalid
	}
	if req.Intent != "" && req.Intent != "query" && req.Intent != "change" && req.Intent != "clarify" && req.Intent != "refuse" {
		return nil, errInvalid
	}
	if req.Resource != "" && !resourceRe.MatchString(req.Resource) {
		return nil, errInvalid
	}
	assistantContent := scrubText(req.AssistantContent, 8000)
	var propArg any
	if req.ProposalId != "" {
		pid, perr := parseUUID(req.ProposalId)
		if perr != nil {
			return nil, errInvalid
		}
		propArg = pid
	}
	var querySpecArg any
	if len(req.QuerySpecJson) > 0 {
		if !json.Valid(req.QuerySpecJson) {
			return nil, errInvalid
		}
		querySpecArg = string(req.QuerySpecJson)
	}
	sensArg := "{}"
	if len(req.SensitivityFlagsJson) > 0 {
		if !json.Valid(req.SensitivityFlagsJson) {
			return nil, errInvalid
		}
		sensArg = string(req.SensitivityFlagsJson)
	}
	eventsArg := "[]"
	if len(req.EventsJson) > 0 {
		if !json.Valid(req.EventsJson) {
			return nil, errInvalid
		}
		eventsArg = string(req.EventsJson)
	}

	var resp pb.CompleteCopilotTurnResponse
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		// Reject late completion if the thread was deleted or expired while generating.
		thread, _, qerr := scanThread(tx.QueryRow(ctx, `SELECT `+threadCols+`
			FROM forma_sys.sys_copilot_threads
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status = 'active' AND expires_at > clock_timestamp()
			FOR UPDATE`, p.WorkspaceID, p.UserID, tid))
		if errors.Is(qerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if qerr != nil {
			return qerr
		}

		turn, uerr := scanTurn(tx.QueryRow(ctx, `UPDATE forma_sys.sys_copilot_turns
			SET status = $5,
			    intent = $6,
			    resource = $7,
			    resource_revision = $8,
			    assistant_content = $9,
			    query_spec = $10::jsonb,
			    proposal_id = $11,
			    error_code = $12,
			    error_message = $13,
			    sensitivity_flags = $14::jsonb,
			    events = $15::jsonb,
			    updated_at = clock_timestamp(),
			    completed_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND turn_key = $4
			RETURNING `+turnCols,
			p.WorkspaceID, p.UserID, tid, req.TurnKey, req.Status, req.Intent, req.Resource,
			req.ResourceRevision, assistantContent, querySpecArg, propArg,
			scrubText(req.ErrorCode, 64), scrubText(req.ErrorMessage, 512), sensArg, eventsArg))
		if errors.Is(uerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if uerr != nil {
			return uerr
		}

		nextTitle := thread.Title
		if thread.TitleSource == "auto" && thread.Title == DefaultTitle && strings.TrimSpace(req.AutoTitle) != "" {
			nextTitle = safeAutoTitle(req.AutoTitle)
		}
		nextResource := thread.LastResource
		if req.Status == "done" && req.Resource != "" {
			nextResource = req.Resource
		}
		normalDays, _, maxDays := retentionDays(ctx, tx, p.WorkspaceID)
		updatedThread, _, terr := scanThread(tx.QueryRow(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET title = $4,
			    last_resource = $5,
			    last_active_at = clock_timestamp(),
			    expires_at = LEAST(clock_timestamp() + ($6::int * interval '1 day'), created_at + ($7::int * interval '1 day')),
			    updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3
			RETURNING `+threadCols,
			p.WorkspaceID, p.UserID, tid, nextTitle, nextResource, normalDays, maxDays))
		if terr != nil {
			return terr
		}
		applyThreadRedaction(p, updatedThread)
		applyTurnRedaction(p, turn)
		resp.Thread = updatedThread
		resp.Turn = turn
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &resp, nil
}

func (s *Server) GetCopilotTurn(ctx context.Context, req *pb.GetCopilotTurnRequest) (*pb.GetCopilotTurnResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	if !turnKeyRe.MatchString(req.TurnKey) {
		return nil, errInvalid
	}
	var resp pb.GetCopilotTurnResponse
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		thread, _, qerr := scanThread(tx.QueryRow(ctx, `SELECT `+threadCols+`
			FROM forma_sys.sys_copilot_threads
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status <> 'deleted' AND expires_at > clock_timestamp()`,
			p.WorkspaceID, p.UserID, tid))
		if errors.Is(qerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if qerr != nil {
			return qerr
		}
		turn, terr := scanTurn(tx.QueryRow(ctx, `SELECT `+turnCols+`
			FROM forma_sys.sys_copilot_turns
			WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND turn_key = $4`,
			p.WorkspaceID, p.UserID, tid, req.TurnKey))
		if errors.Is(terr, pgx.ErrNoRows) {
			return errNotFound
		}
		if terr != nil {
			return terr
		}
		applyThreadRedaction(p, thread)
		applyTurnRedaction(p, turn)
		resp.Thread = thread
		resp.Turn = turn
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &resp, nil
}

func (s *Server) BindCopilotSession(ctx context.Context, req *pb.BindCopilotSessionRequest) (*pb.BindCopilotSessionResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	sid, err := parseUUID(req.SessionId)
	if err != nil {
		return nil, errInvalid
	}
	var out *pb.CopilotThread
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		var ownedSession bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM forma_sys.sys_ai_sessions
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status = 'open' AND expires_at > clock_timestamp())`,
			p.WorkspaceID, p.UserID, sid).Scan(&ownedSession); err != nil {
			return err
		}
		if !ownedSession {
			return errNotFound
		}
		t, _, uerr := scanThread(tx.QueryRow(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET current_session_id = $4, updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status = 'active' AND expires_at > clock_timestamp()
			RETURNING `+threadCols, p.WorkspaceID, p.UserID, tid, sid))
		if errors.Is(uerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if uerr != nil {
			return uerr
		}
		applyThreadRedaction(p, t)
		out = t
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.BindCopilotSessionResponse{Thread: out}, nil
}

func buildGroundedSummary(turns []*pb.CopilotTurn, maxRunes int) string {
	if len(turns) == 0 {
		return ""
	}
	var parts []string
	used := 0
	for _, turn := range turns {
		q := scrubText(turn.UserContent, 80)
		a := scrubText(turn.AssistantContent, 120)
		resTag := ""
		if turn.Resource != "" {
			resTag = fmt.Sprintf("[%s]", turn.Resource)
		}
		line := fmt.Sprintf("#%d%s 问:%s", turn.Seq, resTag, q)
		if a != "" {
			line += " | 答:" + a
		}
		rLen := len([]rune(line))
		if used+rLen+1 > maxRunes && len(parts) > 0 {
			break
		}
		parts = append(parts, line)
		used += rLen + 1
	}
	return strings.Join(parts, "\n")
}

func (s *Server) GetCopilotContext(ctx context.Context, req *pb.GetCopilotContextRequest) (*pb.GetCopilotContextResponse, error) {
	started := time.Now()
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	tid, err := parseUUID(req.ThreadId)
	if err != nil {
		return nil, err
	}
	maxMsgs := int(req.MaxMessages)
	if maxMsgs <= 0 || maxMsgs > maxContextCap {
		maxMsgs = defaultContextMax
	}
	// Each completed turn contributes up to 2 messages (user + assistant).
	turnLimit := (maxMsgs + 1) / 2
	var resp pb.GetCopilotContextResponse
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		t, _, qerr := scanThread(tx.QueryRow(ctx, `SELECT `+threadCols+`
			FROM forma_sys.sys_copilot_threads
			WHERE workspace_id = $1 AND owner_id = $2 AND id = $3 AND status = 'active' AND expires_at > clock_timestamp()`,
			p.WorkspaceID, p.UserID, tid))
		if errors.Is(qerr, pgx.ErrNoRows) {
			return errNotFound
		}
		if qerr != nil {
			return qerr
		}
		applyThreadRedaction(p, t)
		resp.Thread = t

		rows, rerr := tx.Query(ctx, `SELECT `+turnCols+`
			FROM forma_sys.sys_copilot_turns
			WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND status = 'done'
			ORDER BY seq DESC LIMIT $4`, p.WorkspaceID, p.UserID, tid, turnLimit+1)
		if rerr != nil {
			return rerr
		}
		var fetched []*pb.CopilotTurn
		for rows.Next() {
			turn, serr := scanTurn(rows)
			if serr != nil {
				rows.Close()
				return serr
			}
			fetched = append(fetched, turn)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		hasOlder := len(fetched) > turnLimit
		if hasOlder {
			resp.Truncated = true
			fetched = fetched[:turnLimit]
		}
		slices.Reverse(fetched)

		var oldestRecentSeq int64
		if len(fetched) > 0 {
			oldestRecentSeq = fetched[0].Seq
		}

		// M6-08 (H13): Grounded long-session summary with source turn tracking,
		// auth_version & schema revision invalidation, and bounded context budget.
		if hasOlder && oldestRecentSeq > 1 {
			oRows, oerr := tx.Query(ctx, `SELECT `+turnCols+`
				FROM forma_sys.sys_copilot_turns
				WHERE workspace_id = $1 AND owner_id = $2 AND thread_id = $3 AND status = 'done' AND seq < $4
				ORDER BY seq ASC LIMIT 100`, p.WorkspaceID, p.UserID, tid, oldestRecentSeq)
			if oerr != nil {
				return oerr
			}
			var visibleOlder []*pb.CopilotTurn
			var expectedSeqs []int64
			resSet := map[string]struct{}{}
			for oRows.Next() {
				turn, serr := scanTurn(oRows)
				if serr != nil {
					oRows.Close()
					return serr
				}
				applyTurnRedaction(p, turn)
				if turn.Redacted || turn.Intent == "refuse" || adminTextRe.MatchString(turn.UserContent) {
					continue
				}
				visibleOlder = append(visibleOlder, turn)
				expectedSeqs = append(expectedSeqs, turn.Seq)
				if turn.Resource != "" {
					resSet[turn.Resource] = struct{}{}
				}
			}
			oRows.Close()
			if err := oRows.Err(); err != nil {
				return err
			}

			// Compute current resource:revision tags so schema version changes invalidate stale summaries.
			var expectedResTags []string
			for resName := range resSet {
				var curRev int32
				if err := tx.QueryRow(ctx, `SELECT current_revision FROM forma_sys.sys_schemas
					WHERE workspace_id = $1 AND resource = $2`, p.WorkspaceID, resName).Scan(&curRev); err == nil {
					expectedResTags = append(expectedResTags, fmt.Sprintf("%s:v%d", resName, curRev))
				} else {
					expectedResTags = append(expectedResTags, resName+":missing")
				}
			}
			sort.Strings(expectedResTags)

			if len(visibleOlder) == 0 {
				// All older turns were revoked/redacted: invalidate any cached summary immediately.
				_, _ = tx.Exec(ctx, `DELETE FROM forma_sys.sys_copilot_thread_summaries
					WHERE workspace_id = $1 AND thread_id = $2`, p.WorkspaceID, tid)
			} else {
				var cachedText string
				var cachedSeqs []int64
				var cachedRes []string
				var cachedAuthVer int64
				var invalidatedAt *time.Time
				cerr := tx.QueryRow(ctx, `SELECT summary_text, source_turn_seqs, referenced_resources, auth_version, invalidated_at
					FROM forma_sys.sys_copilot_thread_summaries
					WHERE workspace_id = $1 AND thread_id = $2`, p.WorkspaceID, tid).
					Scan(&cachedText, &cachedSeqs, &cachedRes, &cachedAuthVer, &invalidatedAt)

				validCache := cerr == nil &&
					invalidatedAt == nil &&
					cachedAuthVer == p.AuthVersion() &&
					slices.Equal(cachedSeqs, expectedSeqs) &&
					slices.Equal(cachedRes, expectedResTags) &&
					cachedText != ""

				if validCache {
					resp.SummaryText = cachedText
					resp.SummarySourceSeqs = cachedSeqs
					resp.SummaryRebuilt = false
				} else {
					summaryText := buildGroundedSummary(visibleOlder, 1600)
					throughSeq := expectedSeqs[len(expectedSeqs)-1]
					_, uerr := tx.Exec(ctx, `INSERT INTO forma_sys.sys_copilot_thread_summaries
						(workspace_id, thread_id, summary_text, through_seq, source_turn_seqs, referenced_resources, auth_version, invalidated_at, updated_at)
						VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, clock_timestamp())
						ON CONFLICT (workspace_id, thread_id) DO UPDATE
						SET summary_text = EXCLUDED.summary_text,
						    through_seq = EXCLUDED.through_seq,
						    source_turn_seqs = EXCLUDED.source_turn_seqs,
						    referenced_resources = EXCLUDED.referenced_resources,
						    auth_version = EXCLUDED.auth_version,
						    invalidated_at = NULL,
						    updated_at = clock_timestamp()`,
						p.WorkspaceID, tid, summaryText, throughSeq, expectedSeqs, expectedResTags, p.AuthVersion())
					if uerr != nil {
						return uerr
					}
					resp.SummaryText = summaryText
					resp.SummarySourceSeqs = expectedSeqs
					resp.SummaryRebuilt = true
				}
			}
		}

		var msgs []*pb.CopilotContextMessage
		for _, turn := range fetched {
			applyTurnRedaction(p, turn)
			// Never leak revoked, redacted, or admin-privilege-refused messages into LLM context (H06, H07).
			if turn.Redacted || turn.Intent == "refuse" || adminTextRe.MatchString(turn.UserContent) {
				continue
			}
			msgs = append(msgs, &pb.CopilotContextMessage{
				Role:     "user",
				Content:  turn.UserContent,
				Intent:   turn.Intent,
				Resource: turn.Resource,
				Seq:      turn.Seq,
			})
			if turn.AssistantContent != "" {
				msgs = append(msgs, &pb.CopilotContextMessage{
					Role:     "assistant",
					Content:  turn.AssistantContent,
					Intent:   turn.Intent,
					Resource: turn.Resource,
					Seq:      turn.Seq,
				})
			}
		}
		if len(msgs) > maxMsgs {
			resp.Truncated = true
			msgs = msgs[len(msgs)-maxMsgs:]
		}
		resp.Messages = msgs

		totalChars := len([]rune(resp.SummaryText))
		for _, m := range msgs {
			totalChars += len([]rune(m.Content))
		}
		resp.ContextChars = int32(totalChars)
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	slog.Info("copilot_context_built",
		"thread_id", req.ThreadId,
		"messages", len(resp.Messages),
		"summary_sources", len(resp.SummarySourceSeqs),
		"summary_rebuilt", resp.SummaryRebuilt,
		"context_chars", resp.ContextChars,
		"elapsed_ms", time.Since(started).Milliseconds(),
	)
	return &resp, nil
}

func (s *Server) GetCopilotRetentionPolicy(ctx context.Context, _ *pb.GetCopilotRetentionPolicyRequest) (*pb.GetCopilotRetentionPolicyResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	var out pb.CopilotRetentionPolicy
	out.ExecutionSessionTtlHours = 24
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		var updatedAt time.Time
		qerr := tx.QueryRow(ctx, `SELECT normal_retention_days, archive_retention_days, enterprise_max_days, updated_at
			FROM forma_sys.sys_copilot_retention_policies WHERE workspace_id = $1`, p.WorkspaceID).
			Scan(&out.NormalRetentionDays, &out.ArchiveRetentionDays, &out.EnterpriseMaxDays, &updatedAt)
		if errors.Is(qerr, pgx.ErrNoRows) {
			out.NormalRetentionDays = 90
			out.ArchiveRetentionDays = 180
			out.EnterpriseMaxDays = 365
			return nil
		}
		if qerr != nil {
			return qerr
		}
		out.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.GetCopilotRetentionPolicyResponse{Policy: &out}, nil
}

func (s *Server) UpdateCopilotRetentionPolicy(ctx context.Context, req *pb.UpdateCopilotRetentionPolicyRequest) (*pb.UpdateCopilotRetentionPolicyResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	if !slices.Contains(p.Roles, "admin") && !slices.Contains(p.Roles, "super_admin") {
		return nil, errDenied
	}
	if req.NormalRetentionDays < 1 || req.NormalRetentionDays > 3650 ||
		req.ArchiveRetentionDays < 1 || req.ArchiveRetentionDays > 3650 ||
		req.EnterpriseMaxDays < 1 || req.EnterpriseMaxDays > 3650 ||
		req.NormalRetentionDays > req.EnterpriseMaxDays ||
		req.ArchiveRetentionDays > req.EnterpriseMaxDays {
		return nil, errInvalid
	}
	var out pb.CopilotRetentionPolicy
	out.ExecutionSessionTtlHours = 24
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		p, err = p.LockGrants(ctx, tx)
		if err != nil {
			return err
		}
		var updatedAt time.Time
		if err := tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_copilot_retention_policies
			(workspace_id, normal_retention_days, archive_retention_days, enterprise_max_days, updated_at)
			VALUES ($1, $2, $3, $4, clock_timestamp())
			ON CONFLICT (workspace_id) DO UPDATE
			SET normal_retention_days = EXCLUDED.normal_retention_days,
			    archive_retention_days = EXCLUDED.archive_retention_days,
			    enterprise_max_days = EXCLUDED.enterprise_max_days,
			    updated_at = clock_timestamp()
			RETURNING normal_retention_days, archive_retention_days, enterprise_max_days, updated_at`,
			p.WorkspaceID, req.NormalRetentionDays, req.ArchiveRetentionDays, req.EnterpriseMaxDays).
			Scan(&out.NormalRetentionDays, &out.ArchiveRetentionDays, &out.EnterpriseMaxDays, &updatedAt); err != nil {
			return err
		}
		// Enterprise retention cap applies immediately to all threads (including pinned ones).
		if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET expires_at = LEAST(expires_at, created_at + ($2::int * interval '1 day')),
			    updated_at = clock_timestamp()
			WHERE workspace_id = $1 AND status <> 'deleted'`, p.WorkspaceID, req.EnterpriseMaxDays); err != nil {
			return err
		}
		out.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
		return gateway.AuditRecord(ctx, tx, "copilot_retention_policy", p.WorkspaceID)
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return &pb.UpdateCopilotRetentionPolicyResponse{Policy: &out}, nil
}

func (s *Server) RunCopilotCleanup(ctx context.Context, req *pb.RunCopilotCleanupRequest) (*pb.RunCopilotCleanupResponse, error) {
	p, err := requireHuman(ctx)
	if err != nil {
		return nil, err
	}
	if !slices.Contains(p.Roles, "admin") && !slices.Contains(p.Roles, "super_admin") {
		return nil, errDenied
	}
	batch := int(req.BatchLimit)
	if batch <= 0 || batch > 1000 {
		batch = 200
	}
	res, err := s.CleanupBatch(ctx, batch)
	if err != nil {
		return nil, mapErr(err)
	}
	return res, nil
}

// CleanupBatch executes the unified deletion & retention expiry pipeline:
// 1. Delete expired short-lived sys_ai_sessions (never cascades to threads).
// 2. Mark retention-expired threads as deleted and enqueue purge tombstones.
// 3. Physically delete threads with pending tombstones (preserving proposals & audit logs).
func (s *Server) CleanupBatch(ctx context.Context, batchLimit int) (*pb.RunCopilotCleanupResponse, error) {
	if batchLimit <= 0 {
		batchLimit = 200
	}
	var out pb.RunCopilotCleanupResponse
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM forma_sys.sys_ai_sessions WHERE id IN (
			SELECT id FROM forma_sys.sys_ai_sessions WHERE expires_at <= clock_timestamp()
			ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED
		)`, batchLimit)
		if err != nil {
			return err
		}
		out.ExpiredSessionsDeleted = int32(tag.RowsAffected())

		rows, err := tx.Query(ctx, `UPDATE forma_sys.sys_copilot_threads
			SET status = 'deleted', deleted_at = clock_timestamp(), purge_after = clock_timestamp(),
			    current_session_id = NULL, version = version + 1, updated_at = clock_timestamp()
			WHERE id IN (
				SELECT id FROM forma_sys.sys_copilot_threads
				WHERE status <> 'deleted' AND expires_at <= clock_timestamp()
				ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED
			)
			RETURNING workspace_id, owner_id, id`, batchLimit)
		if err != nil {
			return err
		}
		type expiredRef struct{ ws, owner, id string }
		var expired []expiredRef
		for rows.Next() {
			var r expiredRef
			if err := rows.Scan(&r.ws, &r.owner, &r.id); err != nil {
				rows.Close()
				return err
			}
			expired = append(expired, r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		out.ExpiredThreadsMarked = int32(len(expired))
		for _, r := range expired {
			if _, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_copilot_purge_tombstones(workspace_id, owner_id, thread_id, reason)
				VALUES ($1, $2::uuid, $3::uuid, 'retention_expired')
				ON CONFLICT (workspace_id, thread_id) DO NOTHING`, r.ws, r.owner, r.id); err != nil {
				return err
			}
		}

		tRows, err := tx.Query(ctx, `SELECT workspace_id, thread_id
			FROM forma_sys.sys_copilot_purge_tombstones
			WHERE purged_at IS NULL
			ORDER BY requested_at LIMIT $1 FOR UPDATE SKIP LOCKED`, batchLimit)
		if err != nil {
			return err
		}
		type tombRef struct{ ws, tid string }
		var tombs []tombRef
		for tRows.Next() {
			var r tombRef
			if err := tRows.Scan(&r.ws, &r.tid); err != nil {
				tRows.Close()
				return err
			}
			tombs = append(tombs, r)
		}
		tRows.Close()
		if err := tRows.Err(); err != nil {
			return err
		}
		for _, r := range tombs {
			if _, err := tx.Exec(ctx, `DELETE FROM forma_sys.sys_copilot_threads
				WHERE workspace_id = $1 AND id = $2::uuid`, r.ws, r.tid); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_copilot_purge_tombstones
				SET purged_at = clock_timestamp()
				WHERE workspace_id = $1 AND thread_id = $2::uuid`, r.ws, r.tid); err != nil {
				return err
			}
			out.TombstonesPurged++
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// RunBackgroundCleanup executes retention and tombstone purge at startup and every minute.
func (s *Server) RunBackgroundCleanup(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		if _, err := s.CleanupBatch(runCtx, 200); err != nil && ctx.Err() == nil {
			slog.Warn("copilot thread cleanup failed")
		}
		cancel()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func mapErr(err error) error {
	if _, ok := status.FromError(err); ok {
		return err
	}
	return status.Error(codes.Unavailable, "copilot thread service unavailable")
}
