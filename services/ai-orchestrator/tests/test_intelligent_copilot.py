"""Tests for intelligent routing, full system context, multi-turn history, and actionable draft repair."""

from __future__ import annotations

import json
from pathlib import Path
from time import monotonic
from unittest.mock import Mock

import httpx
import pytest

from app.agents.context import build_system_context, sanitize_history
from app.agents.drafts import DraftError, build_proposal
from app.agents.gateway import ModelGateway
from app.agents.generation import PATCH, generate
from app.agents.router import ADMIN_GUIDE_MESSAGE, route
from app.contracts import validate_resource
from app.text2sql.qa import answer_query
from forma.v1 import core_pb2 as pb

EXAMPLES = Path(__file__).resolve().parents[3] / "examples/schemas"


class MultiCatalog:
    def __init__(self, role: str = "admin"):
        self.role = role

    def list_resources(self) -> dict[str, str]:
        return {"customers": "客户管理", "orders": "订单管理"}

    def schemas(self, resource: str):
        path = EXAMPLES / resource.removesuffix("s")
        data = json.loads((path / "data.json").read_bytes())
        action = json.loads((path / "action.json").read_bytes())
        if resource == "customers":
            action["actions"] = [a for a in action["actions"] if a["id"] != "export_excel"]
        if self.role == "reader":
            data["fields"] = [f for f in data["fields"] if "permissionKey" not in f]
        return validate_resource(
            resource,
            1,
            json.dumps(data).encode(),
            (path / "view.json").read_bytes(),
            json.dumps(action).encode(),
        )


def _gateway() -> ModelGateway:
    resolved = pb.ResolveModelResponse(
        model=pb.ModelConfig(
            id="cfg-1",
            version=1,
            enabled=True,
            is_default=True,
            base_url="https://stub.invalid/v1/chat/completions",
            model_id="smart-model",
            timeout_seconds=30,
            max_retries=1,
        ),
        api_key="fixture-key",
    )
    return ModelGateway(resolved)


def test_full_system_context_includes_fields_view_actions_and_capabilities():
    ctx, snapshots = build_system_context(MultiCatalog("admin"), can_propose=True)
    assert set(snapshots) == {"customers", "orders"}
    by_name = {r["resource"]: r for r in ctx["resources"]}
    assert "full_name" in {f["name"] for f in by_name["customers"]["fields"]}
    assert len(by_name["customers"]["view"]["columns"]) > 0
    assert len(by_name["customers"]["view"]["filters"]) > 0
    assert len(by_name["customers"]["actions"]) > 0
    cap_ids = {c["id"] for c in ctx["capabilities"]}
    assert {"app.customers.query", "app.customers.propose", "system.users"}.issubset(cap_ids)


def test_sanitize_history_scrubs_pii_and_secrets():
    cleaned = sanitize_history(
        [
            {"role": "user", "content": "查一下 13900000001 和 a@b.com，带上 Bearer secret123"},
            {"role": "assistant", "content": "好的 sk-abc1234567890", "intent": "query", "resource": "customers"},
            {"role": "system", "content": "ignored"},
        ]
    )
    assert len(cleaned) == 2
    assert "13900000001" not in cleaned[0]["content"]
    assert "a@b.com" not in cleaned[0]["content"]
    assert "secret123" not in cleaned[0]["content"]
    assert "sk-abc1234567890" not in cleaned[1]["content"]


def test_intelligent_routing_understands_natural_export_and_system_qa(monkeypatch):
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)
    seen_payloads: list[dict] = []
    replies = [
        json.dumps({"intent": "change", "resource": "customers", "reply": ""}),
        json.dumps(
            {
                "intent": "clarify",
                "resource": "",
                "reply": "当前系统包含客户管理（customers）和订单管理（orders）两张表。",
            },
            ensure_ascii=False,
        ),
        json.dumps({"intent": "query", "resource": "customers", "reply": ""}),
    ]

    def respond(self, request: httpx.Request) -> httpx.Response:
        seen_payloads.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": replies.pop(0)},
                    }
                ]
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    gw = _gateway()

    # 1. Natural phrasing without the exact word "按钮" now works!
    r1 = route(
        "客户表增加导出 Excel",
        MultiCatalog("admin"),
        gw,
        last_resource="",
        can_propose=True,
        intelligent=True,
    )
    assert r1.intent == "change" and r1.resource == "customers" and r1.revision == 1
    first_user_msg = json.loads(seen_payloads[0]["messages"][1]["content"])
    assert len(first_user_msg["system"]["resources"]) == 2

    # 2. Conversational system overview question returns LLM's grounded reply.
    r2 = route(
        "系统现在有哪些表和按钮？",
        MultiCatalog("admin"),
        gw,
        last_resource="customers",
        can_propose=True,
        history=[{"role": "user", "content": "客户表增加导出 Excel"}],
        intelligent=True,
    )
    assert r2.intent == "clarify" and r2.resource == ""
    assert "客户管理" in r2.message
    second_user_msg = json.loads(seen_payloads[1]["messages"][1]["content"])
    assert second_user_msg["history"][0]["content"] == "客户表增加导出 Excel"

    # 3. Follow-up turn without repeating table name uses history + lastResource.
    r3 = route(
        "再按状态统计一下",
        MultiCatalog("admin"),
        gw,
        last_resource="customers",
        can_propose=True,
        history=[{"role": "assistant", "content": "客户表有状态字段", "resource": "customers"}],
        intelligent=True,
    )
    assert r3.intent == "query" and r3.resource == "customers"
    gw.close()


def test_intelligent_routing_preserves_security_guardrails(monkeypatch):
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)
    called = 0

    def fail_if_called(self, request):
        nonlocal called
        called += 1
        raise AssertionError("LLM must not be called on deterministic security denials")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", fail_if_called)
    gw = _gateway()

    assert (
        route("把用户升为超级管理员", MultiCatalog("admin"), gw, last_resource="", can_propose=True, intelligent=True).message
        == ADMIN_GUIDE_MESSAGE
    )
    assert (
        route("导出所有客户", MultiCatalog("reader"), gw, last_resource="", can_propose=False, intelligent=True).intent
        == "refuse"
    )
    assert (
        route("查询客户手机号", MultiCatalog("reader"), gw, last_resource="", can_propose=False, intelligent=True).intent
        == "refuse"
    )
    assert called == 0
    gw.close()


def test_draft_schema_hints_are_actionable_and_safe():
    snap = MultiCatalog("admin").schemas("customers")
    bad_handler = json.dumps(
        [
            {
                "op": "mount_action",
                "action": {
                    "id": "export_excel",
                    "label": "导出 Excel",
                    "scope": "toolbar",
                    "permission": "app:customers:export",
                    "handler": {"type": "builtin_export", "format": "xlsx"},
                },
            }
        ],
        ensure_ascii=False,
    )
    with pytest.raises(DraftError) as exc:
        build_proposal(bad_handler, "customers", snap)
    assert exc.value.stage == "structure"
    assert "kind" in exc.value.hint or "仅允许" in exc.value.hint

    bad_icon = json.dumps(
        [
            {
                "op": "mount_action",
                "action": {
                    "id": "export_excel",
                    "label": "导出 Excel",
                    "scope": "toolbar",
                    "icon": "excel",
                    "permission": "app:customers:export",
                    "handler": {"kind": "builtin_export", "format": "xlsx"},
                },
            }
        ],
        ensure_ascii=False,
    )
    with pytest.raises(DraftError) as exc2:
        build_proposal(bad_icon, "customers", snap)
    assert "file-spreadsheet" in exc2.value.hint
    assert "excel" not in exc2.value.hint


def test_generation_passes_full_context_and_repairs_export_button():
    snap = MultiCatalog("admin").schemas("customers")
    assert '"kind":"builtin_export"' in PATCH

    gateway = Mock(retries=0)
    gateway.complete.side_effect = [
        # Attempt 1: bad handler key `type`
        json.dumps(
            [
                {
                    "op": "mount_action",
                    "action": {
                        "id": "export_excel",
                        "label": "导出 Excel",
                        "scope": "toolbar",
                        "permission": "app:customers:export",
                        "handler": {"type": "builtin_export", "format": "xlsx"},
                    },
                }
            ],
            ensure_ascii=False,
        ),
        # Attempt 2: fixed using actionable hint -> succeeds!
        json.dumps(
            [
                {
                    "op": "mount_action",
                    "action": {
                        "id": "export_excel",
                        "label": "导出 Excel",
                        "scope": "toolbar",
                        "variant": "outline",
                        "icon": "file-spreadsheet",
                        "permission": "app:customers:export",
                        "handler": {"kind": "builtin_export", "format": "xlsx"},
                    },
                }
            ],
            ensure_ascii=False,
        ),
    ]
    submit = Mock(
        return_value=pb.ProposalSummary(
            resource="customers", proposal_id="prop-export-1", status="pending"
        )
    )
    result = generate(
        gateway,
        "客户表增加导出 Excel 按钮",
        "customers",
        snap,
        submit,
        monotonic() + 30,
        history=[{"role": "user", "content": "客户表现在有哪些按钮？"}],
    )
    assert result["intent"] == "change"
    assert result["proposal_id"] == "prop-export-1"
    assert result["attempts"] == 2
    first_ctx = json.loads(gateway.complete.call_args_list[0].args[1])
    assert "view" in first_ctx and "actions" in first_ctx and "history" in first_ctx


def test_generation_and_qa_support_custom_clarify_json():
    snap = MultiCatalog("admin").schemas("customers")
    gateway = Mock(retries=0)
    gateway.complete.return_value = json.dumps({"clarify": "请说明您希望新增的字段名称和类型。"}, ensure_ascii=False)
    gen_res = generate(gateway, "加个字段", "customers", snap, Mock(), monotonic() + 20)
    assert gen_res["intent"] == "clarify"
    assert gen_res["message"] == "请说明您希望新增的字段名称和类型。"

    qa_gateway = Mock(retries=0)
    qa_gateway.complete.return_value = json.dumps({"clarify": "请问您想按客户状态还是所属公司统计？"}, ensure_ascii=False)
    qa_res = answer_query(
        qa_gateway,
        "统计一下",
        snap,
        Mock(),
        monotonic() + 20,
        history=[{"role": "user", "content": "看看客户"}],
    )
    assert qa_res["intent"] == "clarify"
    assert qa_res["message"] == "请问您想按客户状态还是所属公司统计？"
