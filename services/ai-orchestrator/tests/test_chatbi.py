"""Unit tests for M3-3 single-table query planning, deterministic cards, and bounded Q&A."""

import json
import time
from pathlib import Path

import grpc
import pytest

from app.agents.gateway import Unavailable
from app.contracts import validate_resource
from app.text2sql import MAX_CALLS, PlanError, answer_query, build_answer, parse_plan
from forma.v1 import core_pb2 as pb

ROOT = Path(__file__).resolve().parents[3]


def load_snapshot(name: str, *, hide_phone: bool = False):
    folder = ROOT / "examples" / "schemas" / name
    data = json.loads((folder / "data.json").read_bytes())
    if hide_phone:
        data["fields"] = [f for f in data["fields"] if f["name"] != "phone"]
    return validate_resource(
        data["resource"],
        data["revision"],
        json.dumps(data).encode(),
        (folder / "view.json").read_bytes(),
        (folder / "action.json").read_bytes(),
    )


class FakeGateway:
    def __init__(self, replies, *, retries: int = 0):
        self.replies = list(replies)
        self.retries = retries
        self.calls: list[tuple[str, str]] = []

    def complete(self, instruction: str, payload: str, *, generation_timeout=None):
        self.calls.append((instruction, payload))
        item = self.replies.pop(0)
        if isinstance(item, Exception):
            raise item
        return item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)


class FakeRpcError(grpc.RpcError):
    def __init__(self, code: grpc.StatusCode, detail: str = ""):
        super().__init__()
        self._code = code
        self._detail = detail

    def code(self):
        return self._code

    def details(self):
        return self._detail


def test_parse_plan_valid_and_decimal_normalization():
    orders = load_snapshot("order")
    plan = parse_plan(
        json.dumps(
            {
                "select": ["order_no", "amount", "status"],
                "filters": [
                    {"field": "status", "operator": "eq", "value": "paid"},
                    {"field": "amount", "operator": "between", "value": [100.5, 2500]},
                ],
                "sort": [{"field": "amount", "direction": "desc"}],
                "limit": 50,
            }
        ),
        orders,
    )
    assert plan["limit"] == 50
    assert plan["filters"][1]["value"] == ["100.5", "2500"]


def test_parse_plan_passes_hidden_field_to_core():
    customers = load_snapshot("customer", hide_phone=True)
    # Valid snake_case field hidden from Python snapshot is passed to Core
    # so Core enforces PERMISSION_DENIED vs INVALID_ARGUMENT authoritatively.
    plan = parse_plan('{"select":["full_name","phone"]}', customers)
    assert plan["select"] == ["full_name", "phone"]


@pytest.mark.parametrize(
    ("raw", "stage"),
    [
        ("SELECT * FROM customers", "structure"),
        ('{"select":["full_name"],"select":["status"]}', "structure"),
        ('{"select":["full_name"],"limit":501}', "structure"),
        ('{"select":["full_name"],"extra":1}', "structure"),
        ("{}", "semantic"),
        ('{"select":["sys_users"]}', "semantic"),
        ('{"groupBy":["status"]}', "semantic"),
        (
            '{"select":["full_name"],"groupBy":["status"],"metrics":[{"op":"count","field":"*","alias":"cnt"}]}',
            "semantic",
        ),
        ('{"metrics":[{"op":"sum","field":"full_name","alias":"bad"}]}', "semantic"),
        (
            '{"select":["full_name"],"filters":[{"field":"status","operator":"eq","value":"unknown"}]}',
            "semantic",
        ),
        (
            '{"select":["full_name"],"filters":[{"field":"status","operator":"gt","value":"active"}]}',
            "semantic",
        ),
    ],
)
def test_parse_plan_rejections(raw: str, stage: str):
    customers = load_snapshot("customer")
    with pytest.raises(PlanError) as exc:
        parse_plan(raw, customers)
    assert exc.value.stage == stage


def test_build_answer_reconciles_table_metric_and_bar():
    customers = load_snapshot("customer")
    orders = load_snapshot("order")

    # 1. Bar chart with enum labels
    bar_plan = {
        "select": [],
        "filters": [],
        "groupBy": ["status"],
        "metrics": [{"op": "count", "field": "*", "alias": "cnt", "label": "人数"}],
        "sort": [{"field": "cnt", "direction": "desc"}],
        "limit": 100,
    }
    bar_reply = pb.ExecuteReadQueryResponse(
        resource="customers",
        revision=1,
        columns=[
            pb.QueryColumn(key="status", label="状态", type="enum"),
            pb.QueryColumn(key="cnt", label="人数", type="integer"),
        ],
        rows_json=json.dumps([{"status": "active", "cnt": 1}, {"status": "lead", "cnt": 1}]).encode(),
        row_count=2,
        truncated=False,
    )
    bar = build_answer(bar_plan, customers, bar_reply, attempts=1, failures=[])
    assert bar["visualization"] == "bar"
    assert bar["metrics"] is None
    assert bar["chart"]["type"] == "bar"
    assert bar["chart"]["x_key"] == "status"
    assert bar["chart"]["data"] == [
        {"category": "active", "category_label": "已成交", "values": {"cnt": 1}},
        {"category": "lead", "category_label": "潜在客户", "values": {"cnt": 1}},
    ]
    assert bar["table"]["row_count"] == 2

    # 2. Metric card
    metric_plan = {
        "select": [],
        "filters": [{"field": "status", "operator": "eq", "value": "paid"}],
        "groupBy": [],
        "metrics": [
            {"op": "count", "field": "*", "alias": "order_count", "label": "订单数"},
            {"op": "sum", "field": "amount", "alias": "total_amount", "label": "总金额"},
        ],
        "sort": [],
        "limit": 100,
    }
    metric_reply = pb.ExecuteReadQueryResponse(
        resource="orders",
        revision=1,
        columns=[
            pb.QueryColumn(key="order_count", label="订单数", type="integer"),
            pb.QueryColumn(key="total_amount", label="总金额", type="decimal"),
        ],
        rows_json=json.dumps([{"order_count": 2, "total_amount": "2000.75"}]).encode(),
        row_count=1,
        truncated=False,
    )
    metric = build_answer(metric_plan, orders, metric_reply, attempts=1, failures=[])
    assert metric["visualization"] == "metric"
    assert metric["chart"] is None
    assert metric["metrics"] == [
        {"key": "order_count", "label": "订单数", "value": 2, "type": "integer"},
        {"key": "total_amount", "label": "总金额", "value": "2000.75", "type": "decimal"},
    ]
    assert "2000.75" in metric["summary"]

    # 3. Table card with truncation notice
    table_plan = {
        "select": ["order_no", "amount"],
        "filters": [],
        "groupBy": [],
        "metrics": [],
        "sort": [],
        "limit": 500,
    }
    table_reply = pb.ExecuteReadQueryResponse(
        resource="orders",
        revision=1,
        columns=[
            pb.QueryColumn(key="order_no", label="订单号", type="text"),
            pb.QueryColumn(key="amount", label="金额", type="decimal"),
        ],
        rows_json=json.dumps([{"order_no": "ORD-001", "amount": "1200.50"}]).encode(),
        row_count=1,
        truncated=True,
    )
    table = build_answer(table_plan, orders, table_reply, attempts=1, failures=[])
    assert table["visualization"] == "table"
    assert table["metrics"] is None and table["chart"] is None
    assert table["table"]["truncated"] is True
    assert "上限" in table["summary"]


def test_answer_query_repairs_up_to_two_extra_times():
    customers = load_snapshot("customer")
    gw = FakeGateway(
        [
            {"metrics": [{"op": "sum", "field": "full_name", "alias": "bad"}]},
            {"select": ["unknown_col"]},
            {"groupBy": ["status"], "metrics": [{"op": "count", "field": "*", "alias": "cnt"}]},
        ]
    )
    core_calls = 0

    def execute(plan):
        nonlocal core_calls
        core_calls += 1
        if core_calls == 1:
            raise FakeRpcError(grpc.StatusCode.INVALID_ARGUMENT, "unknown or deprecated select field")
        return pb.ExecuteReadQueryResponse(
            resource="customers",
            revision=1,
            columns=[
                pb.QueryColumn(key="status", label="状态", type="enum"),
                pb.QueryColumn(key="cnt", label="人数", type="integer"),
            ],
            rows_json=b'[{"status":"active","cnt":1}]',
            row_count=1,
            truncated=False,
        )

    result = answer_query(gw, "按状态统计人数", customers, execute, time.monotonic() + 10)
    assert MAX_CALLS == 3
    assert result["intent"] == "query"
    assert result["attempts"] == 3
    assert result["failures"] == ["semantic", "semantic"]
    assert len(gw.calls) == 3
    # Raw business rows must never be sent back to the model.
    assert all("active" not in payload or "enumOptions" in payload for _, payload in gw.calls)


def test_answer_query_exhausted_returns_clarify():
    customers = load_snapshot("customer")
    gw = FakeGateway(
        [
            "not json",
            {"metrics": [{"op": "sum", "field": "full_name", "alias": "bad"}]},
            {"select": ["still_unknown"]},
            {"select": ["full_name"]},  # must never be called
        ]
    )

    def execute(plan):
        raise FakeRpcError(grpc.StatusCode.INVALID_ARGUMENT, "unknown or deprecated select field")

    result = answer_query(gw, "统计客户", customers, execute, time.monotonic() + 10)
    assert result["intent"] == "clarify"
    assert result["attempts"] == 3
    assert result["failures"] == ["structure", "semantic", "semantic"]
    assert len(gw.calls) == 3


def test_answer_query_terminates_immediately_on_permission_denied():
    customers = load_snapshot("customer", hide_phone=True)
    gw = FakeGateway(
        [
            {"select": ["full_name", "phone"]},
            {"select": ["full_name"]},  # must never be reached
        ]
    )

    def execute(plan):
        raise FakeRpcError(grpc.StatusCode.PERMISSION_DENIED, "query field access denied")

    with pytest.raises(grpc.RpcError) as exc:
        answer_query(gw, "列出客户资料", customers, execute, time.monotonic() + 10)
    assert exc.value.code() == grpc.StatusCode.PERMISSION_DENIED
    assert len(gw.calls) == 1


def test_answer_query_terminates_immediately_on_timeout_and_null_clarifies():
    customers = load_snapshot("customer")
    gw_timeout = FakeGateway([{"select": ["full_name"]}, {"select": ["status"]}])

    def slow(_plan):
        raise FakeRpcError(grpc.StatusCode.DEADLINE_EXCEEDED, "read query timed out")

    with pytest.raises(grpc.RpcError) as exc:
        answer_query(gw_timeout, "列出客户", customers, slow, time.monotonic() + 10)
    assert exc.value.code() == grpc.StatusCode.DEADLINE_EXCEEDED
    assert len(gw_timeout.calls) == 1

    gw_null = FakeGateway(["null", {"select": ["full_name"]}])
    res = answer_query(gw_null, "查一下", customers, lambda _p: None, time.monotonic() + 10)
    assert res["intent"] == "clarify"
    assert res["attempts"] == 1
    assert res["failures"] == ["ambiguous"]
    assert len(gw_null.calls) == 1


def test_answer_query_scrubs_pii_and_respects_deadline():
    customers = load_snapshot("customer")
    gw = FakeGateway([{"select": ["full_name"]}])
    res = answer_query(
        gw,
        "查一下 13900000001 和 test@example.com 的客户",
        customers,
        lambda _p: pb.ExecuteReadQueryResponse(
            resource="customers",
            revision=1,
            columns=[pb.QueryColumn(key="full_name", label="姓名", type="text")],
            rows_json=b'[]',
            row_count=0,
        ),
        time.monotonic() + 10,
    )
    assert res["intent"] == "query"
    assert "13900000001" not in gw.calls[0][1]
    assert "test@example.com" not in gw.calls[0][1]

    with pytest.raises(Unavailable):
        answer_query(gw, "查客户", customers, lambda _p: None, time.monotonic() - 1)
