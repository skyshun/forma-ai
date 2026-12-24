package proposal

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/ddl"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (s *Server) submit(ctx context.Context, key string, input map[string]any, restore int32) (*pb.ProposalSummary, error) {
	p, ok := gateway.FromContext(ctx)
	if !ok || !p.Allows("sys:schema:propose") || (restore != 0 && p.Service != "bff") {
		return nil, forbidden
	}
	if !keyPattern.MatchString(key) {
		return nil, badInput
	}
	resource, base := input["resource"].(string), int32(input["baseRevision"].(float64))
	if p.CanGenerate() && base > 0 && !p.Allows("app:"+resource+":read") {
		return nil, forbidden
	}
	gateway.MutationTarget(ctx, resource, "")
	tx, err := begin(ctx, s.db)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(context.Background())

	// Serialize only equivalent request keys. A retry after application must
	// find the original result before checking the now-obsolete base revision.
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,1))", p.WorkspaceID+":"+p.UserID+":"+key); err != nil {
		return nil, err
	}
	existing, err := readProposal(tx.QueryRow(ctx, selectPlan+" WHERE workspace_id=$1 AND proposer_id=$2 AND request_key=$3", p.WorkspaceID, p.UserID, key))
	if err == nil {
		if p.CanGenerate() {
			if err := checkGeneration(ctx, tx, p, key, resource, base); err != nil {
				return nil, err
			}
		}
		if digest(existing.Plan.Input) != digest(input) {
			return nil, status.Error(codes.AlreadyExists, "idempotency key reused with different input")
		}
		gateway.MutationTarget(ctx, resource, existing.ID)
		return existing.summary(p.Service == "ai"), nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	current, err := s.snapshot(ctx, tx, p.WorkspaceID, resource, base, false, false)
	if err != nil {
		return nil, err
	}
	var historical *registry.Snapshot
	summary, _ := input["summary"].(string)
	if restore != 0 {
		snap, err := s.snapshot(ctx, tx, p.WorkspaceID, resource, restore, true, false)
		if err != nil {
			return nil, err
		}
		historical = &snap
		summary = fmt.Sprintf("恢复第 %d 版配置", restore)
	}
	ops, _ := input["operations"].([]any)
	changes, err := plan(s.validator, resource, base, current, ops, historical, time.Now().UTC())
	if err != nil {
		if p.Service == "ai" {
			return nil, status.Error(codes.InvalidArgument, "invalid schema change")
		}
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	sql, err := ddl.Build(current, changes.Target)
	if err != nil {
		return nil, invalidPlan
	}
	if sql == nil {
		sql = []string{}
	}
	if err = ddl.Check(ctx, tx, current, changes.Target); err != nil {
		return nil, precondition(err)
	}
	var expressions ddl.Expressions
	if err = s.preview(ctx, tx, current, changes.Target, &expressions); err != nil {
		return nil, err
	}
	if err = ddl.CheckExpressions(ctx, tx, current, expressions.Before); err != nil {
		return nil, precondition(err)
	}
	if p.CanGenerate() {
		if err := checkGeneration(ctx, tx, p, key, resource, base); err != nil {
			return nil, err
		}
	} else if err = p.Recheck(ctx, tx, "sys:schema:propose"); err != nil {
		return nil, err
	}
	r := proposalRow{Workspace: p.WorkspaceID, Resource: resource, Base: base, Owner: p.UserID, Status: "pending",
		Plan: sealedPlan{Version: plannerVersion, Input: input, Previous: digest(current), Restore: restore, Changes: changes, SQL: sql, Expressions: expressions}}
	r.Hash = r.fingerprint()
	err = tx.QueryRow(ctx, `INSERT INTO forma_sys.sys_change_proposals
		(workspace_id,resource,base_revision,proposer_id,request_key,input_hash,plan_hash,
		 summary,proposal_payload,risk_level,dry_run_sql,status,expires_at)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',clock_timestamp()+interval '30 minutes')
		RETURNING id::text,expires_at`, r.Workspace, resource, base, r.Owner, key, digest(input), r.Hash, summary, r.Plan, changes.Risk, sql).Scan(&r.ID, &r.Expires)
	if err != nil {
		return nil, err
	}
	if err = gateway.AuditMutation(ctx, tx, resource, r.ID, r.Hash, base); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return r.summary(p.Service == "ai"), nil
}

// One canonical request key per routed turn, including all repair attempts.
// Lock after preview so that the owner can still close or advance the session
// while generation is in progress. AppendTurn and CloseSession lock in this order.
func checkGeneration(ctx context.Context, tx pgx.Tx, p gateway.Principal, key, resource string, base int32) error {
	prefix, rest, _ := strings.Cut(key, ":")
	id, sequence, _ := strings.Cut(rest, ":")
	seq, err := strconv.ParseInt(sequence, 10, 64)
	if prefix != "generate" || !idPattern.MatchString(id) || id != strings.ToLower(id) ||
		err != nil || seq < 1 || sequence != strconv.FormatInt(seq, 10) {
		return badInput
	}
	changed := status.Error(codes.Aborted, "generation context changed")
	var expires time.Time
	err = tx.QueryRow(ctx, `SELECT expires_at FROM forma_sys.sys_ai_sessions
		WHERE workspace_id=$1 AND owner_id=$2 AND id=$3 AND status='open' FOR UPDATE`,
		p.WorkspaceID, p.UserID, id).Scan(&expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return changed
	}
	if err != nil {
		return err
	}
	current, err := p.LockGrants(ctx, tx)
	if err != nil {
		return err
	}
	target := resource
	if base == 0 {
		target = ""
	}
	if !current.CanGenerate() || (base > 0 && !current.Allows("app:"+resource+":read")) {
		return forbidden
	}
	// Read in a fresh statement after acquiring the lock to see any winning turn.
	var matches bool
	err = tx.QueryRow(ctx, `SELECT seq=$3 AND content->>'intent'='change' AND content->>'resource'=$4
		AND clock_timestamp()<$5 FROM forma_sys.sys_ai_messages
		WHERE workspace_id=$1 AND session_id=$2 AND role='assistant' ORDER BY seq DESC LIMIT 1`,
		p.WorkspaceID, id, seq, target, expires).Scan(&matches)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !matches) {
		return changed
	}
	return err
}

func precondition(err error) error {
	return checkError(err, "physical schema or constraints do not match")
}

// Keep interruption codes distinct from a rejected schema, even in the sandbox.
func checkError(err error, message string) error {
	mapped := rpcError(err)
	switch status.Code(mapped) {
	case codes.Aborted, codes.DeadlineExceeded, codes.Canceled:
		return mapped
	}
	return status.Error(codes.FailedPrecondition, message)
}

func (s *Server) preview(ctx context.Context, tx pgx.Tx, current, target registry.Snapshot, expressions *ddl.Expressions) error {
	const info = "SELECT current_database(),current_setting('server_version_num')::int / 10000"
	var primary, sandbox string
	var liveVersion, previewVersion int
	if err := tx.QueryRow(ctx, info).Scan(&primary, &liveVersion); err != nil {
		return err
	}
	if err := s.sandbox.QueryRow(ctx, info).Scan(&sandbox, &previewVersion); err != nil {
		return err
	}
	if primary == sandbox || liveVersion != previewVersion {
		return status.Error(codes.FailedPrecondition, "incompatible preview database")
	}
	if err := ddl.Preview(ctx, s.sandbox, current, target, expressions); err != nil {
		return checkError(err, "isolated schema preview failed")
	}
	return nil
}
