"""Run via pnpm run test:routing only. Requires a fresh isolated Core."""

import json
import os
from pathlib import Path

import grpc
import pytest
from fastapi.testclient import TestClient

from app.main import app
from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as rpc

EXAMPLES = Path(__file__).resolve().parents[3] / "examples"
CASES = json.loads((EXAMPLES / "demos/ai-routing/cases.json").read_bytes())
BASE = "/internal/ai/sessions"


def publish(channel, human, name):
    service = rpc.ProposalServiceStub(channel)
    data = json.loads((EXAMPLES / "schemas" / name / "data.json").read_bytes())
    data["revision"] = 0
    payload = {
        "schemaVersion": "1.0",
        "resource": data["resource"],
        "baseRevision": 0,
        "summary": "Create " + name,
        "operations": [{"op": "create_resource", "dataSchema": data}],
    }
    ref = service.CreateProposal(
        pb.CreateProposalRequest(
            proposal_json=json.dumps(payload).encode(), idempotency_key="routing-create-" + name
        ),
        metadata=human,
        timeout=15,
    ).proposal
    proposal = service.GetProposal(
        pb.GetProposalRequest(proposal_id=ref.proposal_id), metadata=human, timeout=5
    ).proposal
    service.ApproveAndApplyProposal(
        pb.ApproveAndApplyProposalRequest(
            proposal_id=proposal.proposal_id, base_revision=0, plan_hash=proposal.plan_hash
        ),
        metadata=human,
        timeout=15,
    )


@pytest.fixture(scope="module")
def environment():
    address = os.environ["FORMA_TEST_GRPC_ADDR"]
    assert address.startswith("127.0.0.1:") and os.environ["AI_ROUTER_MODE"] == "rules"
    assert address == os.environ["AI_CORE_GRPC_ADDR"]
    bff = [("x-forma-service", "bff"), ("x-forma-service-key", os.environ["CORE_BFF_KEY"])]
    with grpc.insecure_channel(address) as channel, TestClient(app) as client:
        auth = rpc.AuthServiceStub(channel)

        def login(email):
            token = auth.Login(
                pb.LoginRequest(email=email, password=os.environ["FORMA_TEST_PASSWORD"]),
                metadata=bff,
                timeout=5,
            ).access_token
            return [*bff, ("authorization", "Bearer " + token)]

        admin = login(os.environ["FORMA_OPERATOR_EMAIL"])
        for name in ("customer", "order"):
            publish(channel, admin, name)
        humans = {"admin": admin, "reader": login("reader@example.test")}

        def headers(role, scope="route"):
            token = auth.IssueDelegation(
                pb.IssueDelegationRequest(scope=scope), metadata=humans[role], timeout=5
            ).access_token
            return {"authorization": "Bearer " + token}

        yield client, headers, channel


def start(client, headers):
    response = client.post(BASE, headers=headers)
    assert response.status_code == 201, response.text
    return BASE + "/" + response.json()["session_id"]


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["id"])
def test_routing(environment, case):
    client, delegate, _ = environment
    headers = delegate(case["role"])
    url = start(client, headers)
    seq = 0
    if previous := case.get("previous"):
        setup = client.post(
            url + "/route",
            headers=headers,
            json={
                "question": "查询 " + previous,
                "expected_seq": 0,
            },
        )
        assert setup.json()["resource"] == previous
        seq = 2
    response = client.post(
        url + "/route",
        headers={**headers, "x-request-id": "routing-" + case["id"]},
        json={"expected_seq": seq, "question": case["question"]},
    )
    assert response.status_code == 200, response.text
    result = response.json()
    actual = {key: result[key] for key in ("intent", "resource")}
    print(case["id"], actual["intent"], actual["resource"] or "-")
    assert actual == case["expected"]
    assert result["revision"] == int(bool(actual["resource"]))
    assert result["session"]["last_seq"] == seq + 2
    if result["intent"] == "clarify":
        assert "请明确" in result["message"]


def test_delegation(environment, monkeypatch):
    client, delegate, channel = environment
    owner = delegate("admin")
    reader = delegate("reader")
    assert client.post(BASE).status_code == 401
    for scope in ("catalog", "propose"):
        assert client.post(BASE, headers=delegate("admin", scope)).status_code == 403
    url = start(client, owner)
    turn = {"expected_seq": 0, "question": "统计客户数量"}
    assert client.get(url, headers=reader).status_code == 404
    assert client.post(url + "/route", headers=reader, json=turn).status_code == 404
    assert client.post(url + "/close", headers=reader).status_code == 404
    monkeypatch.setenv("AI_ROUTER_MODE", "openai")
    assert client.post(url + "/route", headers=owner, json=turn).status_code == 503
    assert client.get(url, headers=owner).json()["last_seq"] == 0
    monkeypatch.setenv("AI_ROUTER_MODE", "rules")
    assert client.post(url + "/route", headers=owner, json=turn).status_code == 200
    assert client.post(url + "/route", headers=owner, json=turn).status_code == 409
    assert client.post(url + "/close", headers=owner).json()["status"] == "closed"
    turn["expected_seq"] = 2
    assert client.post(url + "/route", headers=owner, json=turn).status_code == 409

    ai = [
        ("x-forma-service", "ai"),
        ("x-forma-service-key", os.environ["CORE_AI_KEY"]),
        ("authorization", owner["authorization"]),
    ]
    proposals = rpc.ProposalServiceStub(channel)
    records = rpc.CrudServiceStub(channel)
    for name, method, request in [
        ("propose", proposals.CreateProposal, pb.CreateProposalRequest()),
        ("approve", proposals.ApproveAndApplyProposal, pb.ApproveAndApplyProposalRequest()),
        ("list", records.ListRecords, pb.ListRecordsRequest(resource="customers")),
        ("delete", records.DeleteRecord, pb.DeleteRecordRequest(resource="orders")),
    ]:
        with pytest.raises(grpc.RpcError) as denied:
            method(request, metadata=[*ai, ("x-request-id", "m31-denied-" + name)], timeout=5)
        assert denied.value.code() == grpc.StatusCode.PERMISSION_DENIED
