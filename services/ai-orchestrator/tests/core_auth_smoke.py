"""Run explicitly against an isolated Core with a freshly bootstrapped admin."""

import json
import os

import grpc
import pytest

from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as rpc


def test_core_auth():
    address = os.environ["FORMA_TEST_GRPC_ADDR"]
    assert address.startswith("127.0.0.1:")
    bff = [
        ("x-forma-service", "bff"),
        ("x-forma-service-key", os.environ["CORE_BFF_KEY"]),
    ]
    with grpc.insecure_channel(address) as channel:
        auth = rpc.AuthServiceStub(channel)
        login = auth.Login(
            pb.LoginRequest(
                email=os.environ["FORMA_OPERATOR_EMAIL"],
                password=os.environ["FORMA_TEST_PASSWORD"],
            ),
            metadata=bff,
            timeout=5,
        )
        me = auth.VerifyToken(
            pb.VerifyTokenRequest(access_token=login.access_token), metadata=bff, timeout=5
        )
        assert me.valid and "super_admin" in me.roles and me.workspace_id == "default"
        human = [*bff, ("authorization", "Bearer " + login.access_token)]
        registry = rpc.RegistryServiceStub(channel)
        catalog = registry.ListResources(pb.ListResourcesRequest(), metadata=human, timeout=5)
        assert not catalog.resources
        with pytest.raises(grpc.RpcError) as missing:
            registry.GetResourceSchemas(
                pb.GetResourceSchemasRequest(resource="customers"), metadata=human, timeout=5
            )
        assert missing.value.code() == grpc.StatusCode.NOT_FOUND

        for code, allowed in (("app:customers:read", True), ("field:customers.phone:read", False)):
            result = auth.CheckPermission(
                pb.CheckPermissionRequest(permission_code=code), metadata=human, timeout=5
            )
            assert result.allowed == allowed

        delegation = auth.IssueDelegation(
            pb.IssueDelegationRequest(scope="propose"), metadata=human, timeout=5
        )
        ai = [
            ("x-forma-service", "ai"),
            ("x-forma-service-key", os.environ["CORE_AI_KEY"]),
            ("authorization", "Bearer " + delegation.access_token),
        ]
        proposals = rpc.ProposalServiceStub(channel)
        draft = {
            "schemaVersion": "1.0",
            "resource": "customers",
            "revision": 0,
            "displayName": "Customers",
            "fields": [{"name": "full_name", "label": "Name", "type": "text"}],
        }
        request = {
            "schemaVersion": "1.0",
            "resource": "customers",
            "baseRevision": 0,
            "summary": "Create customers",
            "operations": [{"op": "create_resource", "dataSchema": draft}],
        }
        ref = proposals.CreateProposal(
            pb.CreateProposalRequest(
                proposal_json=json.dumps(request).encode(), idempotency_key="smoke-create-customers"
            ),
            metadata=ai,
            timeout=10,
        ).proposal
        assert ref.status == "pending" and not ref.dry_run_sql and not ref.proposal_json
        preview = proposals.GetProposal(
            pb.GetProposalRequest(proposal_id=ref.proposal_id), metadata=human, timeout=5
        ).proposal
        assert preview.dry_run_sql and preview.HasField("base_revision")
        assert json.loads(preview.proposal_json)["planHash"] == preview.plan_hash
        assert all(json.loads(preview.diff_json)[layer] for layer in ("data", "view", "action"))
        confirm = pb.ApproveAndApplyProposalRequest(
            proposal_id=preview.proposal_id,
            base_revision=preview.base_revision,
            plan_hash=preview.plan_hash,
        )
        with pytest.raises(grpc.RpcError) as rejected:
            proposals.ApproveAndApplyProposal(confirm, metadata=ai, timeout=5)
        assert rejected.value.code() == grpc.StatusCode.PERMISSION_DENIED
        published = proposals.ApproveAndApplyProposal(confirm, metadata=human, timeout=10)
        assert published.result.new_revision == 1
        active = registry.GetResourceSchemas(
            pb.GetResourceSchemasRequest(resource="customers"), metadata=human, timeout=5
        )
        assert active.revision == 1
        assert json.loads(active.view_schema_json)["defaultSort"]["field"] == "created_at"
        assert len(json.loads(active.action_schema_json)["actions"]) == 3

        records = rpc.CrudServiceStub(channel)
        page = pb.ListRecordsRequest(resource="customers", page=1, page_size=10)
        with pytest.raises(grpc.RpcError) as denied:
            records.ListRecords(page, metadata=ai, timeout=5)
        assert denied.value.code() == grpc.StatusCode.PERMISSION_DENIED
        created = records.CreateRecord(
            pb.CreateRecordRequest(resource="customers", payload_json=b'{"full_name":"Ada"}'),
            metadata=human,
            timeout=5,
        )
        items = records.ListRecords(page, metadata=human, timeout=5)
        row = json.loads(created.record_json)
        assert items.total == 1 and json.loads(items.items_json) == [row]
        assert row["id"] == created.record_id and row["row_version"] == 1
        edit = pb.UpdateRecordRequest(
            resource="customers",
            record_id=created.record_id,
            expected_row_version=row["row_version"],
            payload_json=b'{"full_name":"Ada Lovelace"}',
        )
        saved = json.loads(records.UpdateRecord(edit, metadata=human, timeout=5).record_json)
        assert saved["row_version"] == 2 and saved["full_name"] == "Ada Lovelace"
        with pytest.raises(grpc.RpcError) as stale:
            records.UpdateRecord(edit, metadata=human, timeout=5)
        assert stale.value.code() == grpc.StatusCode.ABORTED
        deleted = records.DeleteRecord(
            pb.DeleteRecordRequest(
                resource="customers",
                record_id=created.record_id,
                expected_row_version=saved["row_version"],
            ),
            metadata=human,
            timeout=5,
        )
        assert deleted.deleted
        assert records.ListRecords(page, metadata=human, timeout=5).total == 0
