package proposal

import (
	"testing"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"google.golang.org/grpc/codes"
)

func TestGenerationContext(t *testing.T) {
	s := newProposalTest(t)
	ai := s.generator()
	var id string
	s.check(s.admin.QueryRow(s.ctx, `INSERT INTO forma_sys.sys_ai_sessions(workspace_id,owner_id)
		SELECT workspace_id,id FROM forma_sys.sys_users RETURNING id::text`).Scan(&id))
	turn := func(seq int, intent, target string) {
		s.exec(`INSERT INTO forma_sys.sys_ai_messages(workspace_id,session_id,seq,role,content,request_id)
			VALUES ('default',$1,$2,'assistant',jsonb_build_object('intent',$3::text,'resource',$4::text),'generate-test')`,
			id, seq, intent, target)
	}
	key := "generate:" + id + ":"
	create := s.request("new", 0, map[string]any{
		"op": "create_resource", "dataSchema": map[string]any{
			"resource": "customers", "schemaVersion": "1.0", "revision": 0, "displayName": "Customers",
			"fields": []any{map[string]any{"name": "full_name", "label": "Name", "type": "text"}},
		},
	})
	reject := func(req *pb.CreateProposalRequest, seq string, code codes.Code) {
		t.Helper()
		req.IdempotencyKey = key + seq
		_, err := s.client.CreateProposal(ai, req)
		s.expect(err, code)
	}
	turn(2, "query", "customers")
	reject(create, "2", codes.Aborted)
	turn(4, "change", "customers")
	reject(create, "4", codes.Aborted)
	turn(6, "change", "")
	reject(create, "06", codes.InvalidArgument)
	s.assertSQL("SELECT NOT EXISTS (SELECT FROM forma_sys.sys_change_proposals)")
	create.IdempotencyKey = key + "6"
	resp, err := s.client.CreateProposal(ai, create)
	s.check(err)
	ref := resp.GetProposal()
	if len(ref.ProposalJson) > 0 || len(ref.DryRunSql) > 0 || len(ref.DiffJson) > 0 {
		t.Fatal("generation received privileged preview")
	}
	s.apply(ref, 1)

	patch := s.request("patch", 1, map[string]any{
		"op": "add_field", "field": map[string]any{"name": "remarks", "type": "text", "label": "Remarks"},
	})
	reject(patch, "8", codes.Aborted)
	turn(8, "change", "orders")
	reject(patch, "8", codes.Aborted)
	turn(10, "change", "customers")
	reject(patch, "8", codes.Aborted)
	patch.IdempotencyKey = key + "10"
	_, err = s.client.CreateProposal(ai, patch)
	s.check(err)
	s.exec(`UPDATE forma_sys.sys_roles SET permissions=array_remove(permissions,'app:*:read')`)
	reject(patch, "10", codes.PermissionDenied)
	s.exec(`UPDATE forma_sys.sys_roles SET permissions=array_append(permissions,'app:customers:read')`)
	s.exec("UPDATE forma_sys.sys_ai_sessions SET status='closed'")
	reject(patch, "10", codes.Aborted)
	s.assertSQL("SELECT count(*)=1 FROM forma_sys.sys_change_proposals WHERE status='pending'")
}
