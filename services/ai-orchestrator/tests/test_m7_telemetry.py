"""Unit tests for M7-01 stage & outbound HTTP attempt telemetry and strict sanitization."""

from __future__ import annotations

import http.server
import json
import logging
import threading
from pathlib import Path

import httpx
import pytest

from app.agents.gateway import ModelGateway, Unavailable
from app.agents.generation import generate
from app.contracts import validate_resource
from app.telemetry import stage_scope
from app.text2sql.qa import answer_query
from forma.v1 import core_pb2 as pb

SECRET_KEY = "sk-m7-super-secret-api-key-9999"
SECRET_QUESTION = "SENSITIVE_CHAT_BODY_DO_NOT_LOG_张三手机号13800138000"
SECRET_REPLY = "SENSITIVE_MODEL_REPLY_DO_NOT_LOG"


def _resolved(base_url: str = "https://stub.invalid/v1", retries: int = 0) -> pb.ResolveModelResponse:
    return pb.ResolveModelResponse(
        api_key=SECRET_KEY,
        model=pb.ModelConfig(
            id="11111111-1111-4111-8111-111111111111",
            name="m7-test",
            base_url=base_url,
            model_id="m7-stub-model",
            timeout_seconds=10,
            max_retries=retries,
            enabled=True,
            is_default=True,
            version=3,
        ),
    )


def _extract_traces(caplog: pytest.LogCaptureFixture) -> list[dict]:
    items = []
    for rec in caplog.records:
        msg = rec.getMessage()
        if msg.startswith("m7_trace "):
            items.append(json.loads(msg[len("m7_trace ") :]))
    return items


def _assert_sanitized(caplog: pytest.LogCaptureFixture) -> None:
    joined = "\n".join(rec.getMessage() for rec in caplog.records)
    for forbidden in (SECRET_KEY, SECRET_QUESTION, SECRET_REPLY, "Bearer ", "eyJ"):
        assert forbidden not in joined, f"Sensitive value leaked into logs: {forbidden!r}"


def test_chat_compat_fallback_and_unknown_usage_recorded(monkeypatch, caplog):
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)
    calls = 0

    def respond(self, request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        body = json.loads(request.content)
        if calls == 1 and "max_tokens" in body:
            return httpx.Response(
                400,
                json={"error": {"message": "unsupported parameter: max_tokens"}},
            )
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-m7-1",
                "object": "chat.completion",
                "created": 1,
                "model": "m7-stub-model",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": SECRET_REPLY},
                        "finish_reason": "stop",
                    }
                ],
                # Intentionally omit usage to verify unknown usage is NOT recorded as 0.
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    caplog.set_level(logging.INFO, logger="app.telemetry")

    gw = ModelGateway(_resolved())
    try:
        with stage_scope("req-m7-compat-01", "route", session_id="sess-01") as trace:
            out = gw.complete("sys", SECRET_QUESTION)
            trace.intent = "clarify"
            assert out == SECRET_REPLY
    finally:
        gw.close()

    traces = _extract_traces(caplog)
    attempts = [t for t in traces if t["event"] == "ai_http_attempt"]
    stages = [t for t in traces if t["event"] == "ai_stage"]
    assert len(attempts) == 2
    assert attempts[0]["http_attempt"] == 1
    assert attempts[0]["compat_fallback"] is False
    assert attempts[0]["http_status"] == 400
    assert attempts[0]["outcome"] == "http_error"

    assert attempts[1]["http_attempt"] == 2
    assert attempts[1]["compat_fallback"] is True
    assert attempts[1]["http_status"] == 200
    assert attempts[1]["outcome"] == "ok"
    assert attempts[1]["usage_known"] is False
    assert attempts[1]["input_tokens"] is None
    assert attempts[1]["output_tokens"] is None
    assert attempts[1]["total_tokens"] is None

    assert len(stages) == 1
    stage = stages[0]
    assert stage["request_id"] == "req-m7-compat-01"
    assert stage["model_calls"] == 1
    assert stage["http_attempts"] == 2
    assert stage["usage_known"] is False
    assert stage["total_tokens"] is None
    _assert_sanitized(caplog)


def test_repair_stage_counts_model_calls_http_attempts_and_repairs(monkeypatch, caplog):
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)

    replies = iter(
        [
            '{"bad": true}',  # invalid draft -> repair 1
            json.dumps(
                {
                    "schemaVersion": "1.0",
                    "resource": "vendors",
                    "revision": 0,
                    "displayName": "供应商",
                    "fields": [{"name": "title", "label": "名称", "type": "text"}],
                }
            ),
        ]
    )

    def respond(self, request: httpx.Request) -> httpx.Response:
        content = next(replies)
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-m7-2",
                "object": "chat.completion",
                "created": 1,
                "model": "m7-stub-model",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": content},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 100, "completion_tokens": 40, "total_tokens": 140},
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    caplog.set_level(logging.INFO, logger="app.telemetry")

    gw = ModelGateway(_resolved())
    try:
        with stage_scope("req-m7-repair-01", "generate", session_id="sess-02") as trace:
            result = generate(
                gw,
                SECRET_QUESTION,
                "",
                None,
                lambda prop: pb.ProposalSummary(
                    proposal_id="22222222-2222-4222-8222-222222222222",
                    resource="vendors",
                    base_revision=0,
                    status="pending",
                    impact="safe",
                ),
                deadline=10**9,
            )
            trace.intent = result["intent"]
            trace.resource = result["resource"]
    finally:
        gw.close()

    traces = _extract_traces(caplog)
    attempts = [t for t in traces if t["event"] == "ai_http_attempt"]
    stages = [t for t in traces if t["event"] == "ai_stage"]
    assert len(attempts) == 2
    assert [a["attempt"] for a in attempts] == [1, 2]
    assert [a["http_attempt"] for a in attempts] == [1, 2]
    assert stages[0]["model_calls"] == 2
    assert stages[0]["http_attempts"] == 2
    assert stages[0]["repair_attempts"] == 1
    assert stages[0]["usage_known"] is True
    assert stages[0]["total_tokens"] == 280
    assert stages[0]["validate_ms"] >= 0.0
    _assert_sanitized(caplog)


def test_cancelled_and_error_stages_always_emit(monkeypatch, caplog):
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)

    def fail_transport(self, request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("secret-token-should-not-appear")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", fail_transport)
    caplog.set_level(logging.INFO, logger="app.telemetry")

    gw = ModelGateway(_resolved())
    try:
        with (
            pytest.raises(Unavailable),
            stage_scope("req-m7-err-01", "query", session_id="sess-03"),
        ):
            gw.complete("sys", SECRET_QUESTION)
    finally:
        gw.close()

    with (
        pytest.raises(KeyboardInterrupt),
        stage_scope("req-m7-cancel-01", "generate", session_id="sess-04"),
    ):
        raise KeyboardInterrupt

    traces = _extract_traces(caplog)
    err_stage = next(t for t in traces if t["event"] == "ai_stage" and t["request_id"] == "req-m7-err-01")
    assert err_stage["outcome"] == "error"
    assert err_stage["error_code"] == "transport"
    assert err_stage["http_attempts"] == 1

    cancel_stage = next(t for t in traces if t["event"] == "ai_stage" and t["request_id"] == "req-m7-cancel-01")
    assert cancel_stage["outcome"] == "cancelled"
    assert cancel_stage["error_code"] == "cancelled"
    _assert_sanitized(caplog)


def test_chatbi_query_trace_records_validation_and_reconciliation(monkeypatch, caplog):
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)

    customer_dir = Path(__file__).resolve().parents[3] / "examples" / "schemas" / "customer"
    snapshot = validate_resource(
        "customers",
        1,
        (customer_dir / "data.json").read_bytes(),
        (customer_dir / "view.json").read_bytes(),
        (customer_dir / "action.json").read_bytes(),
    )

    def respond(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-m7-3",
                "object": "chat.completion",
                "created": 1,
                "model": "m7-stub-model",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": json.dumps(
                                {
                                    "groupBy": ["status"],
                                    "metrics": [{"op": "count", "field": "*", "alias": "cnt", "label": "人数"}],
                                    "limit": 100,
                                }
                            ),
                        },
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 50, "completion_tokens": 20, "total_tokens": 70},
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    caplog.set_level(logging.INFO, logger="app.telemetry")

    gw = ModelGateway(_resolved())
    try:
        with stage_scope("req-m7-query-01", "query", session_id="sess-05") as trace:
            ans = answer_query(
                gw,
                SECRET_QUESTION,
                snapshot,
                lambda plan: pb.ExecuteReadQueryResponse(
                    columns=[
                        pb.QueryColumn(key="status", label="状态", type="enum"),
                        pb.QueryColumn(key="cnt", label="人数", type="integer"),
                    ],
                    rows_json=json.dumps([{"status": "active", "cnt": 2}]).encode(),
                    truncated=False,
                ),
                deadline=10**9,
            )
            trace.intent = ans["intent"]
            trace.resource = ans["resource"]
    finally:
        gw.close()

    traces = _extract_traces(caplog)
    stage = next(t for t in traces if t["event"] == "ai_stage" and t["request_id"] == "req-m7-query-01")
    assert stage["outcome"] == "ok"
    assert stage["model_calls"] == 1
    assert stage["http_attempts"] == 1
    assert stage["total_tokens"] == 70
    assert stage["validate_ms"] >= 0.0
    _assert_sanitized(caplog)


def test_real_loopback_http_captures_tcp_connect_ttfb_and_chunk_timings(monkeypatch, caplog):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(length)
            body = json.dumps(
                {
                    "id": "chatcmpl-loopback",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "m7-stub-model",
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": "OK"},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6},
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.handle_request, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{port}/v1"
    monkeypatch.setenv("AI_MODEL_BASE_URLS", base_url)
    caplog.set_level(logging.INFO, logger="app.telemetry")

    gw = ModelGateway(_resolved(base_url=base_url))
    try:
        with stage_scope("req-m7-loopback-01", "model_test"):
            out = gw.complete("Respond with OK only.", "ping", probe=True)
            assert out == "OK"
    finally:
        gw.close()
        thread.join(timeout=2)
        srv.server_close()

    traces = _extract_traces(caplog)
    attempt = next(t for t in traces if t["event"] == "ai_http_attempt")
    assert attempt["reused_connection"] is False
    assert isinstance(attempt["connect_ms"], float) and attempt["connect_ms"] >= 0.0
    assert isinstance(attempt["first_byte_ms"], float) and attempt["first_byte_ms"] >= 0.0
    assert isinstance(attempt["first_chunk_ms"], float) and attempt["first_chunk_ms"] >= 0.0
    assert isinstance(attempt["upstream_ms"], float) and attempt["upstream_ms"] >= attempt["first_byte_ms"]
    assert attempt["usage_known"] is True
    assert attempt["total_tokens"] == 6
    _assert_sanitized(caplog)
