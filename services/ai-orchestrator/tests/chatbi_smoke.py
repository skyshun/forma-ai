"""Isolated M3-3 ChatBI verification, via test:chatbi or explicit eval:chatbi."""

import json
import os
from decimal import Decimal
from time import monotonic

import grpc
import httpx
import pytest
import routing_smoke

from app.agents.gateway import ModelGateway
from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as rpc

environment = routing_smoke.environment

Q_BAR = "按客户状态统计人数。"
Q_METRIC = "统计已付款订单的订单数和总金额。"
Q_TABLE = "列出星河科技的客户姓名和状态。"


def setup_stub(channel, human, monkeypatch, replies, counter):
    models = rpc.ModelServiceStub(channel)
    config = models.SaveModel(
        pb.SaveModelRequest(
            name="chatbi-test",
            base_url="https://api.openai.com/v1",
            model_id="local-chatbi-stub",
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
        counter["calls"] += 1
        assert body["model"] == "local-chatbi-stub"
        assert "synthetic-only" not in str(body)
        # Raw business rows must never be sent to the model.
        assert "13900000001" not in str(body)
        assert "ORD-001" not in str(body)
        reply = replies.pop(0)
        content = reply if isinstance(reply, str) else json.dumps(reply, ensure_ascii=False)
        return httpx.Response(
            200,
            json={
                "id": "fixture",
                "object": "chat.completion",
                "created": 1,
                "model": "local-chatbi-stub",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": content},
                    }
                ],
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)


def seed_data(channel, human):
    crud = rpc.CrudServiceStub(channel)

    def create(resource, payload):
        return crud.CreateRecord(
            pb.CreateRecordRequest(
                resource=resource, payload_json=json.dumps(payload, ensure_ascii=False).encode()
            ),
            metadata=human,
            timeout=5,
        ).record_id

    create(
        "customers",
        {"full_name": "甲", "phone": "13900000001", "company": "星河科技", "status": "active"},
    )
    del_cust = create(
        "customers",
        {"full_name": "乙", "phone": "13900000002", "company": "星河科技", "status": "active"},
    )
    create("customers", {"full_name": "丙", "phone": "13900000003", "status": "lead"})
    crud.DeleteRecord(
        pb.DeleteRecordRequest(resource="customers", record_id=del_cust, expected_row_version=1),
        metadata=human,
        timeout=5,
    )

    create(
        "orders",
        {
            "order_no": "ORD-001",
            "amount": "1200.50",
            "status": "paid",
            "order_date": "2026-12-01",
        },
    )
    create(
        "orders",
        {
            "order_no": "ORD-002",
            "amount": "800.25",
            "status": "paid",
            "order_date": "2026-12-05",
        },
    )
    create(
        "orders",
        {
            "order_no": "ORD-003",
            "amount": "500.00",
            "status": "pending",
            "order_date": "2026-12-10",
        },
    )
    del_ord = create(
        "orders",
        {
            "order_no": "ORD-004",
            "amount": "999.99",
            "status": "paid",
            "order_date": "2026-12-12",
        },
    )
    crud.DeleteRecord(
        pb.DeleteRecordRequest(resource="orders", record_id=del_ord, expected_row_version=1),
        metadata=human,
        timeout=5,
    )


def test_chatbi(environment, monkeypatch):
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
    seed_data(channel, human)

    selection = os.getenv("FORMA_EVALUATION")
    replies: list = []
    counter = {"calls": 0}
    if not selection:
        setup_stub(channel, human, monkeypatch, replies, counter)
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

    def routed_query_turn(role: str, question: str):
        monkeypatch.setenv("AI_ROUTER_MODE", "rules")
        route_headers = delegate(role, "route")
        url = routing_smoke.start(client, route_headers)
        routed = client.post(
            url + "/route",
            headers=route_headers,
            json={"question": question, "expected_seq": 0},
        )
        assert routed.status_code == 200, routed.text
        data = routed.json()
        assert data["intent"] == "query"
        body = {
            "question": question,
            "resource": data["resource"],
            "expected_revision": data["revision"],
            "expected_seq": data["session"]["last_seq"],
        }
        monkeypatch.setenv("AI_ROUTER_MODE", "openai")
        return url, body, route_headers

    # 1. Bar chart: customer count by status (with 2 semantic repairs in stub mode)
    bar_url, bar_body, bar_route_headers = routed_query_turn("admin", Q_BAR)
    assert client.post(bar_url + "/query", headers=bar_route_headers, json=bar_body).status_code == 403
    if not selection:
        replies.extend(
            [
                {"metrics": [{"op": "sum", "field": "full_name", "alias": "bad"}]},
                {"select": ["nonexistent_col"]},
                {
                    "groupBy": ["status"],
                    "metrics": [{"op": "count", "field": "*", "alias": "customer_count", "label": "人数"}],
                    "sort": [{"field": "status", "direction": "asc"}],
                },
            ]
        )
    query_headers = delegate("admin", "query")
    assert client.post(bar_url + "/route", headers=query_headers, json={"question": Q_BAR, "expected_seq": 2}).status_code == 403
    assert client.post(bar_url + "/query", headers=query_headers, json={**bar_body, "expected_seq": 4}).status_code == 409
    assert client.post(bar_url + "/query", headers=query_headers, json={**bar_body, "expected_revision": 2}).status_code == 409

    before = monotonic()
    res = client.post(bar_url + "/query", headers=query_headers, json=bar_body)
    bar = res.json()
    print("BAR", bar, round((monotonic() - before) * 1000), "ms", flush=True)
    assert res.status_code == 200 and bar["intent"] == "query"
    assert bar["visualization"] == "bar" and bar["chart"]["type"] == "bar"
    by_status = {item["category"]: next(iter(item["values"].values())) for item in bar["chart"]["data"]}
    labels = {item["category"]: item["category_label"] for item in bar["chart"]["data"]}
    assert by_status == {"active": 1, "lead": 1}
    assert labels == {"active": "已成交", "lead": "潜在客户"}
    if not selection:
        assert bar["attempts"] == 3 and bar["failures"] == ["semantic", "semantic"]

    # 2. Metric card: paid orders count & exact decimal sum
    metric_url, metric_body, _ = routed_query_turn("admin", Q_METRIC)
    if not selection:
        replies.append(
            {
                "filters": [{"field": "status", "operator": "eq", "value": "paid"}],
                "groupBy": [],
                "metrics": [
                    {"op": "count", "field": "*", "alias": "order_count", "label": "订单数"},
                    {"op": "sum", "field": "amount", "alias": "total_amount", "label": "总金额"},
                ],
            }
        )
    before = monotonic()
    res = client.post(metric_url + "/query", headers=delegate("admin", "query"), json=metric_body)
    metric = res.json()
    print("METRIC", metric, round((monotonic() - before) * 1000), "ms", flush=True)
    assert res.status_code == 200 and metric["intent"] == "query"
    assert metric["visualization"] == "metric" and metric["metrics"]
    values = [item["value"] for item in metric["metrics"]]
    assert 2 in values
    assert any(isinstance(v, str) and Decimal(v) == Decimal("2000.75") for v in values)

    # 3. Table card: filtered customers from 星河科技
    table_url, table_body, _ = routed_query_turn("admin", Q_TABLE)
    if not selection:
        replies.append(
            {
                "select": ["full_name", "status"],
                "filters": [{"field": "company", "operator": "eq", "value": "星河科技"}],
                "sort": [{"field": "full_name", "direction": "asc"}],
            }
        )
    before = monotonic()
    res = client.post(table_url + "/query", headers=delegate("admin", "query"), json=table_body)
    table = res.json()
    print("TABLE", table, round((monotonic() - before) * 1000), "ms", flush=True)
    assert res.status_code == 200 and table["intent"] == "query"
    assert table["visualization"] == "table"
    assert table["table"]["row_count"] == 1
    row = table["table"]["rows"][0]
    assert row["full_name"] == "甲" and row["status"] == "active"

    if selection:
        return

    # 4. Exhausting 3 semantic failures returns clarify (no 4th call).
    exhaust_url, exhaust_body, _ = routed_query_turn("admin", Q_BAR)
    calls_before = counter["calls"]
    replies.extend(
        [
            "not json",
            {"metrics": [{"op": "sum", "field": "full_name", "alias": "bad"}]},
            {"select": ["missing_field"]},
            {"select": ["full_name"]},  # must never be consumed
        ]
    )
    exhaust = client.post(exhaust_url + "/query", headers=delegate("admin", "query"), json=exhaust_body)
    assert exhaust.status_code == 200
    payload = exhaust.json()
    assert payload["intent"] == "clarify" and payload["attempts"] == 3
    assert counter["calls"] - calls_before == 3
    replies.clear()

    # 5. Reader querying unauthorized phone fails immediately on attempt 1 (0 retries) and audits denial.
    reader_url, reader_body, _ = routed_query_turn("reader", Q_TABLE)
    calls_before = counter["calls"]
    replies.extend([{"select": ["full_name", "phone"]}, {"select": ["full_name"]}])
    reader_headers = {**delegate("reader", "query"), "x-request-id": "m33-denied-phone"}
    denied = client.post(reader_url + "/query", headers=reader_headers, json=reader_body)
    assert denied.status_code == 403
    assert counter["calls"] - calls_before == 1
    replies.clear()

    # Reader explicitly asking for phone in question is blocked before any LLM call.
    calls_before = counter["calls"]
    direct_phone = client.post(
        reader_url + "/query",
        headers=delegate("reader", "query"),
        json={**reader_body, "question": "列出客户姓名和手机号"},
    )
    assert direct_phone.status_code == 403
    assert counter["calls"] == calls_before

    # 6. Query delegation cannot call ProposalService or CrudService directly.
    q_md = [
        ("x-forma-service", "ai"),
        ("x-forma-service-key", os.environ["CORE_AI_KEY"]),
        ("authorization", delegate("admin", "query")["authorization"]),
        ("x-request-id", "m33-denied-rpc"),
    ]
    with pytest.raises(grpc.RpcError) as exc:
        rpc.CrudServiceStub(channel).ListRecords(
            pb.ListRecordsRequest(resource="customers", page=1, page_size=10),
            metadata=q_md,
            timeout=5,
        )
    assert exc.value.code() == grpc.StatusCode.PERMISSION_DENIED
    with pytest.raises(grpc.RpcError) as exc:
        rpc.ProposalServiceStub(channel).CreateProposal(
            pb.CreateProposalRequest(proposal_json=b"{}", idempotency_key="bad-key"),
            metadata=q_md,
            timeout=5,
        )
    assert exc.value.code() == grpc.StatusCode.PERMISSION_DENIED
