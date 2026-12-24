package proposal

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/forma-ai/forma/services/core-engine/internal/ddl"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (s *Server) decide(ctx context.Context, id string, base *int32, hash string, reason *string) (*proposalRow, error) {
	p, ok := gateway.FromContext(ctx)
	if !ok || p.Service != "bff" || p.Scope != "human" || !p.Allows("sys:schema:approve") {
		return nil, forbidden
	}
	if base == nil || !idPattern.MatchString(id) {
		return nil, badInput
	}
	kind := "approve"
	payload := map[string]any{"proposalId": id, "baseRevision": float64(*base), "planHash": hash}
	if reason != nil {
		if strings.TrimSpace(*reason) == "" {
			return nil, badInput
		}
		kind = "reject"
		payload["reason"] = *reason
	}
	if s.inputs[kind].Validate(payload) != nil {
		return nil, badInput
	}

	tx, err := begin(ctx, s.db)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(context.Background())
	var resource string
	err = tx.QueryRow(ctx, "SELECT resource FROM forma_sys.sys_change_proposals WHERE workspace_id=$1 AND id=$2", p.WorkspaceID, id).Scan(&resource)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, status.Error(codes.NotFound, "proposal not found")
	}
	if err != nil {
		return nil, err
	}
	gateway.MutationTarget(ctx, resource, id)
	// Even the first publication has a resource lock, before any row exists.
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", p.WorkspaceID+":"+resource); err != nil {
		return nil, err
	}
	row, err := readProposal(tx.QueryRow(ctx, selectPlan+" WHERE workspace_id=$1 AND id=$2 AND resource=$3 FOR UPDATE", p.WorkspaceID, id, resource))
	if err != nil {
		return nil, err
	}
	if row.Hash != hash || row.Base != *base {
		return nil, invalidPlan
	}
	if err = p.Recheck(ctx, tx, "sys:schema:approve"); err != nil {
		return nil, err
	}
	if reason == nil {
		twoPerson, err := gateway.RequiresTwoPersonApproval(ctx, tx, p.WorkspaceID)
		if err != nil {
			return nil, err
		}
		if twoPerson && row.Owner == p.UserID {
			return nil, status.Error(codes.PermissionDenied, "two-person approval required: proposer cannot self-approve")
		}
	}
	if reason == nil && row.Status == "applied" {
		return row, nil
	}
	if row.Status != "pending" {
		return nil, invalidPlan
	}
	revision := row.Base
	if reason != nil {
		if err = row.transition(ctx, tx, p.UserID, "rejected", reason); err != nil {
			return nil, err
		}
	} else {
		if err = s.publish(ctx, tx, p, row); err != nil {
			return nil, err
		}
		revision = *row.Result
	}
	if err = gateway.AuditMutation(ctx, tx, resource, row.ID, hash, revision); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	if reason == nil {
		registry.Invalidate(ctx, s.cache, row.Workspace, row.Resource, row.Base)
	}
	return row, nil
}

func (r *proposalRow) transition(ctx context.Context, tx pgx.Tx, user, state string, reason *string) error {
	tag, err := tx.Exec(ctx, `UPDATE forma_sys.sys_change_proposals
		SET status=$1, approver_id=$2, decision_reason=$3, decided_at=clock_timestamp()
		WHERE workspace_id=$4 AND id=$5 AND status='pending' AND expires_at > clock_timestamp()`,
		state, user, reason, r.Workspace, r.ID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return invalidPlan
	}
	r.Status = state
	return nil
}

func (s *Server) publish(ctx context.Context, tx pgx.Tx, p gateway.Principal, row *proposalRow) error {
	current, err := s.snapshot(ctx, tx, row.Workspace, row.Resource, row.Base, false, true)
	if err != nil {
		return err
	}
	next := row.Base + 1
	target := row.Plan.Changes.Target
	if digest(current) != row.Plan.Previous || s.validator.Validate(row.Resource, next, target) != nil || row.fingerprint() != row.Hash {
		return invalidPlan
	}
	// Only execute freshly compiled, allowlisted SQL. Stored SQL is a preview.
	statements, err := ddl.Build(current, target)
	if err != nil || !slices.Equal(statements, row.Plan.SQL) {
		return invalidPlan
	}
	if err = ddl.Lock(ctx, tx, current); err != nil {
		return precondition(err)
	}
	if err = ddl.Check(ctx, tx, current, target); err != nil {
		return precondition(err)
	}
	if err = ddl.CheckExpressions(ctx, tx, current, row.Plan.Expressions.Before); err != nil {
		return precondition(err)
	}
	if err = p.Recheck(ctx, tx, "sys:schema:approve"); err != nil {
		return err
	}
	if err = row.transition(ctx, tx, p.UserID, "approved", nil); err != nil {
		return err
	}
	for _, stmt := range statements {
		if _, err = tx.Exec(ctx, stmt); err != nil {
			return err
		}
	}
	if err = ddl.Check(ctx, tx, target, target); err != nil {
		return precondition(err)
	}
	if err = ddl.CheckExpressions(ctx, tx, target, row.Plan.Expressions.After); err != nil {
		return precondition(err)
	}
	if err = writeRevision(ctx, tx, p, row, target, next); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE forma_sys.sys_change_proposals SET status='applied',result_revision=$3
		WHERE workspace_id=$1 AND id=$2 AND status='approved'`, row.Workspace, row.ID, next)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return invalidPlan
	}
	row.Status, row.Result = "applied", &next
	return nil
}

func writeRevision(ctx context.Context, tx pgx.Tx, p gateway.Principal, r *proposalRow, target registry.Snapshot, next int32) error {
	_, err := tx.Exec(ctx, `INSERT INTO forma_sys.sys_schema_revisions
		(workspace_id,resource,revision,data_schema,view_schema,action_schema,applied_sql,
		 reversible,proposal_id,applied_by,restored_from_revision,plan_hash)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,nullif($11::integer,0),$12)`,
		r.Workspace, r.Resource, next, target.Data, target.View, target.Action, r.Plan.SQL,
		r.Plan.Changes.Reversible, r.ID, p.UserID, r.Plan.Restore, r.Hash)
	if err != nil {
		return err
	}
	args := []any{r.Workspace, r.Resource, target.Data["displayName"], next, target.Data, target.View, target.Action}
	query := `INSERT INTO forma_sys.sys_schemas
		(workspace_id,resource,display_name,current_revision,data_schema,view_schema,action_schema)
		VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id,resource) DO NOTHING`
	if r.Base > 0 {
		query = `UPDATE forma_sys.sys_schemas SET display_name=$3,current_revision=$4,
			data_schema=$5,view_schema=$6,action_schema=$7,updated_at=clock_timestamp()
			WHERE workspace_id=$1 AND resource=$2 AND current_revision=$8`
		args = append(args, r.Base)
	}
	tag, err := tx.Exec(ctx, query, args...)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return stale
	}
	return nil
}
