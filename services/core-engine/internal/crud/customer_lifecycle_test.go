package crud_test

import (
	"encoding/json"
	"os"
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/protobuf/encoding/protojson"
)

// TestCustomerLifecycle runs the archived examples against the same customer
// table and session throughout. All business writes go through the gRPC client.
func TestCustomerLifecycle(t *testing.T) {
	f := newFixture(t)
	examples, err := os.ReadFile("../../../../examples/demos/customer-core/requests.json")
	f.check(err)
	var req struct {
		CreateAlpha, CreateBeta, EditAlpha, Deprecate, CreateGamma, Rollback, EditGamma, CompanyFilter json.RawMessage
	}
	f.check(json.Unmarshal(examples, &req))
	draft, err := os.ReadFile("../../../../examples/schemas/customer/data.json")
	f.check(err)
	var data map[string]any
	f.check(json.Unmarshal(draft, &data))
	data["revision"] = 0
	create, err := json.Marshal(map[string]any{
		"schemaVersion": "1.0", "resource": "customers", "baseRevision": 0, "summary": "创建客户表",
		"operations": []any{map[string]any{"op": "create_resource", "dataSchema": data}},
	})
	f.check(err)
	submit := func(key string, body []byte) *pb.ProposalSummary {
		t.Helper()
		res, err := f.proposals.CreateProposal(f.step(key), &pb.CreateProposalRequest{IdempotencyKey: key, ProposalJson: body})
		f.check(err)
		f.audit(key, pb.ProposalService_CreateProposal_FullMethodName, res.Proposal.ProposalId, codes.OK)
		return res.Proposal
	}
	first := submit("create-table", create)
	f.assertSQL(`SELECT to_regclass('app_data.customers') IS NULL
  AND NOT EXISTS (SELECT FROM forma_sys.sys_schemas)
  AND NOT EXISTS (SELECT FROM forma_sys.sys_schema_revisions)`)
	menu, err := f.catalog.ListResources(f.ctx, &pb.ListResourcesRequest{})
	f.check(err)
	if len(menu.Resources) != 0 {
		t.Fatal("pending table was visible in the registry")
	}
	f.confirm(first, 1)
	f.companyVisible(1, true)
	v1 := f.revisionSnapshot(1)
	t.Log("v1: approved creation, company visible")

	insert := func(step string, payload []byte) string {
		t.Helper()
		res, err := f.CreateRecord(f.step(step), &pb.CreateRecordRequest{Resource: "customers", PayloadJson: payload})
		f.check(err)
		f.audit(step, pb.CrudService_CreateRecord_FullMethodName, res.RecordId, codes.OK)
		return res.RecordId
	}
	alpha := insert("insert-alpha", req.CreateAlpha)
	beta := insert("insert-beta", req.CreateBeta)
	edit := func(step, id string, version int64, payload []byte, want codes.Code) {
		t.Helper()
		_, err := f.UpdateRecord(f.step(step), &pb.UpdateRecordRequest{
			Resource: "customers", RecordId: id, ExpectedRowVersion: version, PayloadJson: payload})
		f.expect(err, want)
		if want != codes.OK {
			id = ""
		}
		f.audit(step, pb.CrudService_UpdateRecord_FullMethodName, id, want)
	}
	edit("edit-alpha", alpha, 1, req.EditAlpha, codes.OK)
	deleted, err := f.DeleteRecord(f.step("delete-beta"), &pb.DeleteRecordRequest{
		Resource: "customers", RecordId: beta, ExpectedRowVersion: 1})
	f.check(err)
	if !deleted.Deleted {
		t.Fatal("expected soft delete")
	}
	f.audit("delete-beta", pb.CrudService_DeleteRecord_FullMethodName, beta, codes.OK)
	all := &pb.ListRecordsRequest{Resource: "customers", Page: 1, PageSize: 10, SortField: "phone"}
	row := f.list(all, 1, 1)[0]
	if row["id"] != alpha || row["company"] != "甲示例公司" || row["row_version"] != float64(2) {
		t.Fatal("v1 CRUD readback failed")
	}

	before := f.customerState()
	_, err = f.CreateRecord(f.step("duplicate"), &pb.CreateRecordRequest{Resource: "customers", PayloadJson: req.CreateAlpha})
	f.expect(err, codes.AlreadyExists)
	f.audit("duplicate", pb.CrudService_CreateRecord_FullMethodName, "", codes.AlreadyExists)
	f.unchanged(before)

	hide := submit("hide-company", req.Deprecate)
	f.companyVisible(1, true)
	f.confirm(hide, 2)
	f.companyVisible(2, false)
	v2 := f.revisionSnapshot(2)
	before = f.customerState()
	edit("hidden-write", alpha, 2, req.EditGamma, codes.InvalidArgument)
	filtered := &pb.ListRecordsRequest{Resource: "customers", Page: 1, PageSize: 10, FiltersJson: req.CompanyFilter}
	_, err = f.ListRecords(f.step("hidden-filter"), filtered)
	f.expect(err, codes.InvalidArgument)
	f.audit("hidden-filter", pb.CrudService_ListRecords_FullMethodName, "", codes.InvalidArgument)
	f.unchanged(before)
	gamma := insert("insert-gamma", req.CreateGamma)
	for _, r := range f.list(all, 2, 2) {
		if _, ok := r["company"]; ok {
			t.Fatal("v2 exposed company")
		}
	}
	f.assertSQL(`SELECT company='甲示例公司' AND row_version=2 FROM app_data.customers WHERE id=$1`, alpha)
	t.Log("v2: hidden reads and writes rejected, original value retained, new row accepted")

	var rollback pb.CreateRollbackProposalRequest
	f.check(protojson.Unmarshal(req.Rollback, &rollback))
	restore, err := f.proposals.CreateRollbackProposal(f.step("restore"), &rollback)
	f.check(err)
	f.audit("restore", pb.ProposalService_CreateRollbackProposal_FullMethodName, restore.Proposal.ProposalId, codes.OK)
	f.companyVisible(2, false)
	// Fail after the decision has started. The same pending plan must remain usable.
	_, err = f.admin.Exec(f.ctx, `ALTER TABLE forma_sys.sys_schema_revisions ADD CONSTRAINT block_restore CHECK (restored_from_revision IS NULL)`)
	f.check(err)
	before = f.customerState()
	_, err = f.proposals.ApproveAndApplyProposal(f.step("blocked-restore"), confirmation(restore.Proposal))
	f.expect(err, codes.FailedPrecondition)
	f.audit("blocked-restore", pb.ProposalService_ApproveAndApplyProposal_FullMethodName, restore.Proposal.ProposalId, codes.FailedPrecondition)
	f.unchanged(before)
	f.companyVisible(2, false)
	_, err = f.admin.Exec(f.ctx, "ALTER TABLE forma_sys.sys_schema_revisions DROP CONSTRAINT block_restore")
	f.check(err)
	f.confirm(restore.Proposal, 3)
	f.companyVisible(3, true)
	rows := f.list(all, 2, 2)
	value, present := rows[1]["company"]
	if rows[0]["id"] != alpha || rows[0]["company"] != "甲示例公司" || rows[0]["row_version"] != float64(2) ||
		rows[1]["id"] != gamma || !present || value != nil || rows[1]["row_version"] != float64(1) || rows[1]["status"] != "lead" {
		t.Fatal("restoring the field changed customer data or row versions")
	}
	edit("edit-gamma", gamma, 1, req.EditGamma, codes.OK)
	match := f.list(filtered, 1, 1)[0]
	if match["id"] != gamma || match["company"] != "丙示例公司" || match["row_version"] != float64(2) {
		t.Fatal("restored field not writable and filterable")
	}
	f.assertSQL(`SELECT deleted_at IS NOT NULL AND row_version=2 FROM app_data.customers WHERE id=$1`, beta)
	f.verifyHistory()
	if v1 != f.revisionSnapshot(1) || v2 != f.revisionSnapshot(2) {
		t.Fatal("restoration rewrote published history")
	}
	t.Log("v3: restored v1 configuration, retained both active rows and one soft deletion, verified history and audits")
}
