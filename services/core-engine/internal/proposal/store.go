package proposal

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/ddl"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const plannerVersion = "forma-m1-v1"

// Hash the typed, canonical JSON representation, never the client's raw bytes
// or PostgreSQL's JSONB text rendering. State transitions are outside the plan.
type sealedPlan struct {
	Expressions ddl.Expressions
	Version     string
	Input       map[string]any
	Previous    string
	Restore     int32
	Changes     Changes
	SQL         []string
}

type proposalRow struct {
	ID, Workspace, Resource, Owner string
	Base                           int32
	Plan                           sealedPlan
	Hash, Status                   string
	Expires                        time.Time
	Result                         *int32
}

func digest(value any) string {
	raw, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

func (row *proposalRow) fingerprint() string {
	return digest([]any{row.Workspace, row.Resource, row.Owner, row.Base, row.Plan})
}

const selectPlan = `SELECT id::text, workspace_id,resource,proposer_id,base_revision,
	proposal_payload,coalesce(plan_hash,''),status,expires_at,result_revision,risk_level,dry_run_sql,
	coalesce(input_hash,'') FROM forma_sys.sys_change_proposals`

func readProposal(record pgx.Row) (*proposalRow, error) {
	var r proposalRow
	var raw []byte
	var risk, inputHash string
	var sql []string
	var expiry *time.Time
	err := record.Scan(&r.ID, &r.Workspace, &r.Resource, &r.Owner, &r.Base, &raw, &r.Hash, &r.Status, &expiry, &r.Result, &risk, &sql, &inputHash)
	if err != nil {
		return nil, err
	}
	if expiry == nil || r.Hash == "" || json.Unmarshal(raw, &r.Plan) != nil || r.Plan.Version != plannerVersion ||
		risk != r.Plan.Changes.Risk || digest(sql) != digest(r.Plan.SQL) || inputHash != digest(r.Plan.Input) ||
		r.Hash != r.fingerprint() || (r.Status == "applied" && r.Result == nil) {
		return nil, invalidPlan
	}
	r.Expires = *expiry
	return &r, nil
}

func (r *proposalRow) summary(ai bool) *pb.ProposalSummary {
	c := r.Plan.Changes
	out := &pb.ProposalSummary{
		ProposalId: r.ID, Resource: r.Resource, Status: r.Status, BaseRevision: &r.Base,
		RiskLevel: c.Risk, PlanHash: r.Hash, ExpiresAt: r.Expires.UTC().Format(time.RFC3339Nano),
		Impact: c.Impact, ResultRevision: r.Result,
	}
	// AI only needs a reference for the human review card.
	if ai {
		out.Impact = "Human review required"
		return out
	}
	out.DryRunSql = r.Plan.SQL
	out.DiffJson, _ = json.Marshal(c.Diff)
	detail := map[string]any{"proposalId": r.ID, "resource": r.Resource, "baseRevision": r.Base,
		"status": r.Status, "expiresAt": out.ExpiresAt, "riskLevel": c.Risk, "planHash": r.Hash,
		"impact": c.Impact, "dryRunSqlPreview": r.Plan.SQL, "diff": c.Diff}
	if r.Result != nil {
		detail["resultRevision"] = *r.Result
	}
	out.ProposalJson, _ = json.Marshal(detail)
	return out
}

func (s *Server) snapshot(ctx context.Context, tx pgx.Tx, workspace, resource string, revision int32, history, lock bool) (registry.Snapshot, error) {
	var snap registry.Snapshot
	var actual int32
	query := `SELECT current_revision,data_schema,view_schema,action_schema
		FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2`
	args := []any{workspace, resource}
	if history {
		query = `SELECT revision,data_schema,view_schema,action_schema FROM forma_sys.sys_schema_revisions
			WHERE workspace_id=$1 AND resource=$2 AND revision=$3`
		args = append(args, revision)
	} else if lock {
		query += " FOR UPDATE"
	}
	err := tx.QueryRow(ctx, query, args...).Scan(&actual, &snap.Data, &snap.View, &snap.Action)
	if errors.Is(err, pgx.ErrNoRows) {
		if history {
			return snap, status.Error(codes.NotFound, "revision not found")
		}
		if revision == 0 {
			return snap, nil
		}
		return snap, stale
	}
	if err != nil {
		return snap, err
	}
	if actual != revision || actual < 1 {
		return snap, stale
	}
	if s.validator.Validate(resource, actual, snap) != nil {
		return snap, invalidPlan
	}
	return snap, nil
}

func begin(ctx context.Context, db *pgxpool.Pool) (pgx.Tx, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='15s';
		SET LOCAL standard_conforming_strings=on; SET LOCAL search_path=pg_catalog;
		SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO, YMD'`)
	if err != nil {
		tx.Rollback(context.Background())
		return nil, err
	}
	return tx, nil
}
