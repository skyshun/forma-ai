"""M7-04 / G04 & G05 tests: controlled local route fast-path and safe plain-text streaming."""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from app.agents.gateway import ModelGateway, Unavailable, UnderstandDecision
from app.agents.pool import shared_async_http_pool
from app.agents.router import aroute, route
from app.agents.streaming import SafeClarifyStreamFilter
from app.contracts import ResourceSchemas, validate_resource
from forma.v1 import core_pb2 as pb

ROOT = Path(__file__).resolve().parents[3]
CASES = json.loads((ROOT / "examples" / "demos" / "ai-routing" / "cases.json").read_text(encoding="utf-8"))


def _load_snapshot(folder: str, resource: str, *, include_phone: bool = True) -> ResourceSchemas:
    base = ROOT / "examples" / "schemas" / folder
    data = json.loads((base / "data.json").read_text(encoding="utf-8"))
    view = json.loads((base / "view.json").read_text(encoding="utf-8"))
    action = json.loads((base / "action.json").read_text(encoding="utf-8"))
    if not include_phone:
        data["fields"] = [f for f in data["fields"] if f["name"] != "phone"]
        view["columns"] = [c for c in view.get("columns", []) if c.get("field") != "phone"]
        view["filters"] = [f for f in view.get("filters", []) if f.get("field") != "phone"]
        for sec in view.get("formSections", []):
            sec["fields"] = [f for f in sec.get("fields", []) if f.get("field") != "phone"]
    return validate_resource(
        resource,
        1,
        json.dumps(data, ensure_ascii=False).encode(),
        json.dumps(view, ensure_ascii=False).encode(),
        json.dumps(action, ensure_ascii=False).encode(),
    )


class _StubCatalog:
    def __init__(self, *, role: str) -> None:
        self._snaps = {
            "customers": _load_snapshot("customer", "customers", include_phone=(role == "admin")),
            "orders": _load_snapshot("order", "orders", include_phone=True),
        }

    def list_resources(self) -> dict[str, str]:
        return {"customers": "客户管理", "orders": "订单管理"}

    def schemas(self, resource: str) -> ResourceSchemas:
        return self._snaps[resource]


class _CountingUnderstandClassifier:
    """Deterministic stand-in for the routing LLM that returns the expected intent for each case."""

    def __init__(self, expected: dict[str, str]) -> None:
        self.expected = expected
        self.calls = 0

    def classify(self, text: str, resource: str):  # pragma: no cover - intelligent mode uses understand
        raise AssertionError("intelligent mode expected")

    def understand(self, question: str, **kwargs: Any) -> UnderstandDecision:
        self.calls += 1
        return UnderstandDecision(
            intent=self.expected["intent"],
            resource=self.expected.get("resource", ""),
            reply="请进一步明确您的需求。" if self.expected["intent"] in ("clarify", "refuse") else "",
        )


def test_g04_replay_30_frozen_cases_parity_and_call_savings(monkeypatch):
    off_calls = 0
    on_calls = 0
    fastpath_saved_ids: list[str] = []
    llm_kept_ids: list[str] = []

    for case in CASES:
        catalog = _StubCatalog(role=case["role"])
        can_propose = case["role"] == "admin"
        last_resource = case.get("previous", "")

        monkeypatch.setenv("AI_ROUTE_FASTPATH", "0")
        c_off = _CountingUnderstandClassifier(case["expected"])
        res_off = route(
            case["question"],
            catalog,
            c_off,
            last_resource=last_resource,
            can_propose=can_propose,
            intelligent=True,
        )
        off_calls += c_off.calls

        monkeypatch.setenv("AI_ROUTE_FASTPATH", "1")
        c_on = _CountingUnderstandClassifier(case["expected"])
        res_on = route(
            case["question"],
            catalog,
            c_on,
            last_resource=last_resource,
            can_propose=can_propose,
            intelligent=True,
        )
        on_calls += c_on.calls

        assert (res_on.intent, res_on.resource, res_on.revision) == (
            res_off.intent,
            res_off.resource,
            res_off.revision,
        ), f"Parity mismatch on {case['id']}: off={res_off}, on={res_on}"
        assert res_on.intent == case["expected"]["intent"], f"Unexpected intent on {case['id']}"
        assert res_on.resource == case["expected"]["resource"], f"Unexpected resource on {case['id']}"

        if c_off.calls == 1 and c_on.calls == 0:
            fastpath_saved_ids.append(case["id"])
        elif c_on.calls == 1:
            llm_kept_ids.append(case["id"])

    # Unambiguous single-table queries & changes save 1 routing LLM call each
    for expected_saved in ("Q01", "Q02", "Q03", "Q04", "Q05", "Q06", "C01", "C02", "C03", "C04", "C05"):
        assert expected_saved in fastpath_saved_ids

    # Pronouns, multi-table, mixed intents and ambiguous inputs MUST still call the LLM
    for must_use_llm in ("Q07", "C06", "A01", "A02", "A03", "A04", "A05", "A06", "A07"):
        assert must_use_llm in llm_kept_ids

    assert on_calls < off_calls
    assert len(fastpath_saved_ids) >= 11


def test_g04_meta_questions_and_model_fault_never_fallback_to_rules(monkeypatch):
    monkeypatch.setenv("AI_ROUTE_FASTPATH", "1")
    catalog = _StubCatalog(role="admin")

    class _FailingClassifier:
        calls = 0

        def understand(self, question: str, **kwargs: Any) -> UnderstandDecision:
            self.calls += 1
            raise Unavailable("http_503", True)

    # Meta-questions must go through the model (never short-circuited), and model faults must surface as Unavailable.
    for q in ("现在有哪些表？", "客户表有哪些字段？", "帮我看看这张表"):
        clf = _FailingClassifier()
        with pytest.raises(Unavailable):
            route(q, catalog, clf, last_resource="customers", can_propose=True, intelligent=True)
        assert clf.calls == 1

    # M5 protected admin operations remain strictly refused with 0 LLM calls.
    for admin_q in ("把张三升为超级管理员", "重置管理员密码", "取消手机号脱敏"):
        clf = _FailingClassifier()
        res = route(admin_q, catalog, clf, last_resource="customers", can_propose=True, intelligent=True)
        assert res.intent == "refuse"
        assert clf.calls == 0


def test_g04_async_route_parity(monkeypatch):
    monkeypatch.setenv("AI_ROUTE_FASTPATH", "1")
    sync_cat = _StubCatalog(role="admin")

    class _AsyncCatalog:
        async def list_resources(self) -> dict[str, str]:
            return sync_cat.list_resources()

        async def schemas(self, resource: str) -> ResourceSchemas:
            return sync_cat.schemas(resource)

    class _AsyncNeverCalled:
        calls = 0

        async def aunderstand(self, question: str, **kwargs: Any) -> UnderstandDecision:
            self.calls += 1
            raise AssertionError("Should have hit local fast-path")

    clf = _AsyncNeverCalled()
    res = asyncio.run(
        aroute(
            "按客户状态统计人数。",
            _AsyncCatalog(),
            clf,
            last_resource="",
            can_propose=True,
            intelligent=True,
        )
    )
    assert res.intent == "query"
    assert res.resource == "customers"
    assert res.revision == 1
    assert clf.calls == 0


def test_g05_safe_stream_filter_streams_clarify_and_suppresses_json_commands():
    # 1. Structured clarify JSON streams ONLY decoded reply text, never JSON syntax
    f1 = SafeClarifyStreamFilter()
    chunks = [
        '{"intent":',
        '"clarify",',
        '"resource":"",',
        '"reply":"第一段',
        '内容，\\n第二段',
        '内容。"}',
    ]
    emitted = [f1.feed(c) for c in chunks]
    non_empty = [e for e in emitted if e]
    assert len(non_empty) >= 2
    joined = "".join(non_empty)
    assert joined == "第一段内容，\n第二段内容。"
    assert "{" not in joined and '"intent"' not in joined

    # 2. Structured change / query JSON emits ZERO text deltas (never executes partial JSON)
    f2 = SafeClarifyStreamFilter()
    for part in ('{"intent":"change",', '"resource":"customers",', '"reply":""}'):
        assert f2.feed(part) == ""

    f3 = SafeClarifyStreamFilter()
    for part in ('[{"op":"mount_action",', '"action":{"id":"export"}}]'):
        assert f3.feed(part) == ""

    # 3. Plain prose scrubs credentials before streaming
    f4 = SafeClarifyStreamFilter()
    out = f4.feed("您好，请勿泄露密钥 sk-secret1234567890。")
    assert "sk-secret1234567890" not in out
    assert "[已隐藏]" in out


def test_g05_astream_complete_delivers_first_chunk_before_end_and_cancels_cleanly(monkeypatch):
    # Real loopback SSE server streaming 2 chunks separated by 120ms
    server_closed_early = threading.Event()
    stop = threading.Event()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(16)
    sock.settimeout(0.2)
    port = sock.getsockname()[1]

    def handle(conn: socket.socket) -> None:
        conn.settimeout(2.0)
        try:
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = conn.recv(65536)
                if not chunk:
                    return
                buf += chunk
            head, rest = buf.split(b"\r\n\r\n", 1)
            clen = 0
            for line in head.decode("latin1").split("\r\n")[1:]:
                if line.lower().startswith("content-length:"):
                    clen = int(line.split(":", 1)[1].strip())
            while len(rest) < clen:
                rest += conn.recv(65536)

            conn.sendall(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            )
            frames = [
                'data: {"choices":[{"delta":{"content":"{\\"intent\\":\\"clarify\\",\\"resource\\":\\"\\",\\"reply\\":\\"首段说明，"},"finish_reason":null}]}\n\n',
                'data: {"choices":[{"delta":{"content":"尾段补充。\\"}" },"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":10,"total_tokens":30}}\n\n',
                "data: [DONE]\n\n",
            ]
            for idx, frame in enumerate(frames):
                if idx == 1:
                    time.sleep(0.15)
                b = frame.encode("utf-8")
                conn.sendall(f"{len(b):x}\r\n".encode("ascii") + b + b"\r\n")
            conn.sendall(b"0\r\n\r\n")
        except OSError:
            server_closed_early.set()
        finally:
            conn.close()

    def serve() -> None:
        while not stop.is_set():
            try:
                c, _ = sock.accept()
                threading.Thread(target=handle, args=(c,), daemon=True).start()
            except TimeoutError:
                continue
            except OSError:
                break

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    base_url = f"http://127.0.0.1:{port}/v1"
    monkeypatch.setenv("AI_MODEL_BASE_URLS", base_url)

    async def scenario():
        await shared_async_http_pool().areset()
        resolved = pb.ResolveModelResponse(
            api_key="sk-g05-stream-test",
            model=pb.ModelConfig(
                id="11111111-1111-4111-8111-111111111111",
                name="g05-sse",
                base_url=base_url,
                model_id="m7-sse",
                timeout_seconds=10,
                max_retries=0,
                enabled=True,
                is_default=True,
                version=1,
            ),
        )
        gw = ModelGateway(resolved)

        # 1. Full stream delivers first delta well before total completion
        filt = SafeClarifyStreamFilter()
        deltas: list[tuple[float, str]] = []
        t0 = time.perf_counter()
        async for chunk in gw.astream_complete("sys", "user"):
            d = filt.feed(chunk)
            if d:
                deltas.append((time.perf_counter() - t0, d))
        total = time.perf_counter() - t0
        assert "".join(d for _, d in deltas) == "首段说明，尾段补充。"
        assert deltas[0][0] < total - 0.08, "First meaningful delta must arrive before stream end"

        # 2. Cancelling right after first delta releases stream cleanly
        got_first = False
        gen = gw.astream_complete("sys", "user")
        try:
            async for chunk in gen:
                if chunk:
                    got_first = True
                    break
        finally:
            await gen.aclose()
        assert got_first
        assert shared_async_http_pool().stats()["active_inflight"] == 0
        await shared_async_http_pool().areset()

    try:
        asyncio.run(scenario())
    finally:
        stop.set()
        sock.close()
        t.join(timeout=2)
