"""Isolated M3-2 verification, via test:generation or explicit eval:generation."""

import json
import os
from time import monotonic

import grpc
import httpx
import pytest
import routing_smoke

from app.agents.gateway import ModelGateway
from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as rpc

environment = routing_smoke.environment
CREATE = "新建供应商表 suppliers，只需要一个普通文本字段 supplier_name，标签为供应商名称。"
PATCH = "给客户表增加一个可空文本字段 channel，标签为渠道，不修改其他内容。"
DATA = {
    "schemaVersion": "1.0",
    "revision": 0,
    "resource": "suppliers",
    "displayName": "供应商",
    "fields": [{"type": "text", "label": "供应商名称", "name": "supplier_name"}],
}
OPS = [{"op": "add_field", "field": {"type": "text", "name": "channel", "label": "渠道"}}]


def setup_stub(channel, human, monkeypatch, replies):
    models = rpc.ModelServiceStub(channel)
    config = models.SaveModel(
        pb.SaveModelRequest(
            name="test",
            base_url="https://api.openai.com/v1",
            model_id="local-stub",
            api_key="synthetic-only",
            enabled=True,
            timeout_seconds=10,
        ),
        metadata=human,
        timeout=5,
    ).model
    models.SetDefaultModel(pb.SetDefaultModelRequest(id=config.id), metadata=human, timeout=5)

    def send(self, request):
        body = json.loads(request.content)
        assert body["model"] == "local-stub"
        assert body["max_completion_tokens"] == 4096
        assert "synthetic-only" not in str(body)
        return httpx.Response(
            200,
            json={
                "id": "fixture",
                "object": "chat.completion",
                "created": 1,
                "model": "local-stub",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": json.dumps(replies.pop(0))},
                    }
                ],
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)


def test_generation(environment, monkeypatch):
    client, delegate, channel = environment
    bff = [("x-forma-service", "bff"), ("x-forma-service-key", os.environ["CORE_BFF_KEY"])]
    login = rpc.AuthServiceStub(channel).Login(
        pb.LoginRequest(
            email=os.environ["FORMA_OPERATOR_EMAIL"], password=os.environ["FORMA_TEST_PASSWORD"]
        ),
        metadata=bff,
        timeout=5,
    )
    human = [*bff, ("authorization", "Bearer " + login.access_token)]
    selection = os.getenv("FORMA_EVALUATION")
    replies = []
    if not selection:
        setup_stub(channel, human, monkeypatch, replies)
    else:
        selected = json.loads(selection)
        original = ModelGateway.complete

        def measured(gateway, *args, **kwargs):
            assert gateway.config_id == selected["id"] and gateway.version == selected["version"]
            assert gateway.model == selected["model"] and gateway.retries == 0
            response = original(gateway, *args, **kwargs)
            print("Model", selected, "usage", gateway.usage, flush=True)
            return response

        monkeypatch.setattr(ModelGateway, "complete", measured)

    with pytest.raises(grpc.RpcError) as denied:
        delegate("reader", "generate")
    assert denied.value.code() == grpc.StatusCode.PERMISSION_DENIED

    def turn(question):
        monkeypatch.setenv("AI_ROUTER_MODE", "rules")
        headers = delegate("admin")
        url = routing_smoke.start(client, headers)
        result = client.post(
            url + "/route",
            headers=headers,
            json={
                "question": question,
                "expected_seq": 0,
            },
        ).json()
        assert result["intent"] == "change"
        body = {
            "question": question,
            "resource": result["resource"] or "suppliers",
            "base_revision": result["revision"],
            "expected_seq": 2,
        }
        monkeypatch.setenv("AI_ROUTER_MODE", "openai")
        url += "/generate"
        assert client.post(url, headers=headers, json=body).status_code == 403
        return url, body

    for question, field in [(CREATE, "supplier_name"), (PATCH, "channel")]:
        url, body = turn(question)
        if not selection:
            if question == CREATE:
                replies.append(DATA)
            else:
                replies.extend(
                    [
                        DATA,
                        [{"op": "deprecate_field", "fieldName": "unknown"}],
                        [{"op": "toggle_action", "actionId": "not_published", "enabled": False}],
                        OPS,
                    ]
                )
        headers = delegate("admin", "generate")
        assert (
            client.post(url, headers=headers, json={**body, "expected_seq": 4}).status_code == 409
        )
        before = monotonic()
        response = client.post(url, headers=headers, json=body)
        result = response.json()
        print(body["resource"], result, round((monotonic() - before) * 1000), "ms", flush=True)
        assert response.status_code == 200 and result["status"] == "pending"
        assert set(result) == {
            "proposal_id",
            "status",
            "intent",
            "attempts",
            "failures",
            "resource",
            "message",
        }
        assert result["resource"] == body["resource"] and 1 <= result["attempts"] <= 4
        if not selection:
            assert not replies
            if question == PATCH:
                assert result["failures"] == ["structure", "references", "preview"]
            replies.append(DATA if question == CREATE else OPS)
            replay = client.post(url, headers=headers, json=body)
            assert replay.json()["proposal_id"] == result["proposal_id"]
        preview = (
            rpc.ProposalServiceStub(channel)
            .GetProposal(
                pb.GetProposalRequest(proposal_id=result["proposal_id"]), metadata=human, timeout=5
            )
            .proposal
        )
        assert preview.base_revision == body["base_revision"] and preview.plan_hash
        assert field in " ".join(preview.dry_run_sql) and preview.diff_json
    if not selection:
        url, body = turn(PATCH)
        replies.extend([DATA] * 4)
        exhausted = client.post(url, headers=delegate("admin", "generate"), json=body).json()
        assert exhausted["intent"] == "clarify" and exhausted["attempts"] == 4
        assert "proposal_id" not in exhausted and not replies
