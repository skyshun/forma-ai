package crud_test

import (
	"context"
	"encoding/json"
	"fmt"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
)

func (f *fixture) step(key string) context.Context {
	return metadata.AppendToOutgoingContext(f.ctx, "x-request-id", "customer-"+key)
}

func (f *fixture) assertSQL(sql string, args ...any) {
	f.t.Helper()
	var passed bool
	f.check(f.admin.QueryRow(f.ctx, sql, args...).Scan(&passed))
	if !passed {
		f.t.Fatalf("failed database assertion: %s", sql)
	}
}

func (f *fixture) audit(step, method, target string, code codes.Code) {
	f.t.Helper()
	// Rejected writes may not resolve a trusted record ID.
	f.assertSQL(`SELECT count(*)=1 AND bool_and((action=$2 AND resource='customers'
  AND actor_id=(SELECT id::text FROM forma_sys.sys_users WHERE email='crud@example.test')
  AND metadata->>'service'='bff' AND metadata->>'result'=$3
  AND coalesce(target_id,'')=$4) IS TRUE)
  FROM forma_sys.sys_audit_logs WHERE workspace_id='default' AND request_id=$1`,
		"customer-"+step, method, code.String(), target)
}

// Capture the entire database state relevant to this resource, excluding the
// independent failure audit. No row or plan contents are printed on failure.
func (f *fixture) customerState() string {
	f.t.Helper()
	var state string
	f.check(f.admin.QueryRow(f.ctx, `SELECT jsonb_build_array(
  (SELECT jsonb_agg(r ORDER BY id) FROM app_data.customers r),
  (SELECT jsonb_agg(s ORDER BY id) FROM forma_sys.sys_schemas s),
  (SELECT jsonb_agg(h ORDER BY revision) FROM forma_sys.sys_schema_revisions h),
  (SELECT jsonb_agg(p ORDER BY id) FROM forma_sys.sys_change_proposals p))::text`).Scan(&state))
	return state
}

func (f *fixture) unchanged(before string) {
	f.t.Helper()
	if f.customerState() != before {
		f.t.Fatal("failed operation changed records, schema, history or proposals")
	}
}

func confirmation(p *pb.ProposalSummary) *pb.ApproveAndApplyProposalRequest {
	return &pb.ApproveAndApplyProposalRequest{ProposalId: p.ProposalId, BaseRevision: p.BaseRevision, PlanHash: p.PlanHash}
}

func (f *fixture) confirm(p *pb.ProposalSummary, next int32) {
	f.t.Helper()
	read, err := f.proposals.GetProposal(f.ctx, &pb.GetProposalRequest{ProposalId: p.ProposalId})
	f.check(err)
	card := read.Proposal
	if card.Status != "pending" || card.Resource != "customers" || card.BaseRevision == nil || *card.BaseRevision != next-1 ||
		card.PlanHash != p.PlanHash || len(card.PlanHash) != 64 || (len(card.DryRunSql) > 0) != (next == 1) {
		f.t.Fatalf("unexpected preview for v%d", next)
	}
	var diff map[string][]json.RawMessage
	f.check(json.Unmarshal(card.DiffJson, &diff))
	if len(diff["data"]) == 0 || len(diff["view"]) == 0 || (next == 1 && len(diff["action"]) == 0) {
		f.t.Fatalf("missing preview changes for v%d", next)
	}
	key := fmt.Sprintf("confirm-%d", next)
	applied, err := f.proposals.ApproveAndApplyProposal(f.step(key), confirmation(card))
	f.check(err)
	if applied.Result.Status != "applied" || applied.Result.NewRevision != next {
		f.t.Fatalf("wrong result for v%d", next)
	}
	f.audit(key, pb.ProposalService_ApproveAndApplyProposal_FullMethodName, p.ProposalId, codes.OK)
}

func (f *fixture) companyVisible(revision int32, want bool) {
	f.t.Helper()
	res, err := f.catalog.GetResourceSchemas(f.ctx, &pb.GetResourceSchemasRequest{Resource: "customers"})
	f.check(err)
	if res.Revision != revision {
		f.t.Fatalf("registry at v%d, want v%d", res.Revision, revision)
	}
	var data struct{ Fields []struct{ Name string } }
	type ref struct{ Field string }
	var view struct {
		Columns, Filters []ref
		Form             struct{ Sections []struct{ Fields []ref } }
	}
	f.check(json.Unmarshal(res.DataSchemaJson, &data))
	f.check(json.Unmarshal(res.ViewSchemaJson, &view))
	var field, column, filter, form bool
	for _, item := range data.Fields {
		field = field || item.Name == "company"
	}
	for _, item := range view.Columns {
		column = column || item.Field == "company"
	}
	for _, item := range view.Filters {
		filter = filter || item.Field == "company"
	}
	for _, section := range view.Form.Sections {
		for _, item := range section.Fields {
			form = form || item.Field == "company"
		}
	}
	if field != want || column != want || filter != want || form != want {
		f.t.Fatalf("company visibility inconsistent at v%d", revision)
	}
}

func (f *fixture) revisionSnapshot(revision int32) string {
	f.t.Helper()
	var snapshot string
	f.check(f.admin.QueryRow(f.ctx, `SELECT to_jsonb(h)::text FROM forma_sys.sys_schema_revisions h
		WHERE workspace_id='default' AND resource='customers' AND revision=$1`, revision).Scan(&snapshot))
	return snapshot
}

func (f *fixture) verifyHistory() {
	f.t.Helper()
	f.assertSQL(`SELECT array_agg(h.revision ORDER BY h.revision)=ARRAY[1,2,3]
  AND bool_and((p.status='applied' AND p.result_revision=h.revision AND p.base_revision=h.revision-1
   AND p.approver_id=h.applied_by AND p.plan_hash=h.plan_hash AND h.applied_sql=p.dry_run_sql
   AND (cardinality(h.applied_sql)>0)=(h.revision=1)
   AND h.restored_from_revision IS NOT DISTINCT FROM CASE WHEN h.revision=3 THEN 1 END
   AND a.actor_id=h.applied_by AND a.metadata->>'planHash'=h.plan_hash
   AND (a.metadata->>'revision')::integer=h.revision) IS TRUE)
  FROM forma_sys.sys_schema_revisions h
  LEFT JOIN forma_sys.sys_change_proposals p ON (p.workspace_id,p.resource,p.id)=(h.workspace_id,h.resource,h.proposal_id)
  LEFT JOIN forma_sys.sys_audit_logs a ON a.workspace_id=h.workspace_id AND a.target_id=p.id::text
   AND a.request_id='customer-confirm-'||h.revision
  WHERE h.workspace_id='default' AND h.resource='customers'`)
	f.assertSQL(`SELECT s.current_revision=3 AND s.data_schema=b.data_schema AND s.view_schema=b.view_schema AND s.action_schema=b.action_schema
  AND a.data_schema-'revision'=b.data_schema-'revision'
  AND a.view_schema-'revision'=b.view_schema-'revision'
  AND a.action_schema-'revision'=b.action_schema-'revision'
  FROM forma_sys.sys_schemas s JOIN forma_sys.sys_schema_revisions a USING(workspace_id,resource)
  JOIN forma_sys.sys_schema_revisions b USING(workspace_id,resource)
  WHERE s.resource='customers' AND a.revision=1 AND b.revision=3`)
	f.assertSQL(`SELECT NOT EXISTS (SELECT FROM forma_sys.sys_audit_logs
  WHERE metadata::text LIKE '%1390000000%' OR metadata::text LIKE '%示例公司%')`)
}
