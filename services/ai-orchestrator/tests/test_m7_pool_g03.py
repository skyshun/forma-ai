"""M7-03 / G03 verification: connection reuse, per-request credentials, isolation, limits & shutdown."""

from __future__ import annotations

import asyncio
import json
import logging
import socket
import threading
import time
from typing import Any

import pytest

from app.agents.gateway import ModelGateway, Unavailable
from app.agents.pool import shared_async_http_pool, shared_http_pool
from app.telemetry import stage_scope
from forma.v1 import core_pb2 as pb


def _resolved(
    base_url: str,
    *,
    model_id: str,
    api_key: str,
    config_id: str = "11111111-1111-4111-8111-111111111111",
    version: int = 1,
    timeout: int = 10,
) -> pb.ResolveModelResponse:
    return pb.ResolveModelResponse(
        api_key=api_key,
        model=pb.ModelConfig(
            id=config_id,
            name=f"cfg-{model_id}",
            base_url=base_url,
            model_id=model_id,
            timeout_seconds=timeout,
            max_retries=0,
            enabled=True,
            is_default=True,
            version=version,
        ),
    )


class _KeepAliveStub:
    """Real HTTP/1.1 keep-alive TCP server recording connection IDs, auth, cookies and models."""

    def __init__(self, *, delay_s: float = 0.0, set_cookie: bool = True) -> None:
        self.delay_s = delay_s
        self.set_cookie = set_cookie
        self.records: list[dict[str, Any]] = []
        self._conn_seq = 0
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(64)
        self._sock.settimeout(0.2)
        self.port = self._sock.getsockname()[1]
        self._threads: list[threading.Thread] = []
        self._accept_thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._accept_thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def _accept_loop(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with self._lock:
                self._conn_seq += 1
                cid = self._conn_seq
            t = threading.Thread(target=self._handle_conn, args=(conn, cid), daemon=True)
            self._threads.append(t)
            t.start()

    def _handle_conn(self, conn: socket.socket, cid: int) -> None:
        conn.settimeout(2.0)
        buf = b""
        try:
            while not self._stop.is_set():
                while b"\r\n\r\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        return
                    buf += chunk
                head, rest = buf.split(b"\r\n\r\n", 1)
                lines = head.decode("latin1").split("\r\n")
                headers: dict[str, str] = {}
                for line in lines[1:]:
                    if ":" in line:
                        k, v = line.split(":", 1)
                        headers[k.strip().lower()] = v.strip()
                clen = int(headers.get("content-length", "0"))
                while len(rest) < clen:
                    chunk = conn.recv(65536)
                    if not chunk:
                        return
                    rest += chunk
                raw_body, buf = rest[:clen], rest[clen:]
                payload = json.loads(raw_body.decode("utf-8"))
                with self._lock:
                    self.records.append(
                        {
                            "conn_id": cid,
                            "auth": headers.get("authorization", ""),
                            "cookie": headers.get("cookie", ""),
                            "model": payload.get("model", ""),
                        }
                    )
                if self.delay_s > 0:
                    time.sleep(self.delay_s)
                reply = json.dumps(
                    {
                        "id": f"chatcmpl-{cid}",
                        "object": "chat.completion",
                        "created": 1,
                        "model": payload.get("model", ""),
                        "choices": [
                            {
                                "index": 0,
                                "message": {"role": "assistant", "content": "OK"},
                                "finish_reason": "stop",
                            }
                        ],
                        "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6},
                    }
                ).encode("utf-8")
                extra = "Set-Cookie: tenant_leak=secret-a; Path=/\r\n" if self.set_cookie else ""
                resp = (
                    f"HTTP/1.1 200 OK\r\n"
                    f"Content-Type: application/json\r\n"
                    f"Content-Length: {len(reply)}\r\n"
                    f"Connection: keep-alive\r\n"
                    f"{extra}\r\n"
                ).encode("latin1") + reply
                conn.sendall(resp)
        except OSError:
            pass
        finally:
            conn.close()

    def close(self) -> None:
        self._stop.set()
        self._sock.close()
        self._accept_thread.join(timeout=2)
        for t in self._threads:
            t.join(timeout=1)


def test_sync_pool_g03_reuses_conn_rotates_key_model_and_blocks_cookies(monkeypatch, caplog):
    stub = _KeepAliveStub(set_cookie=True)
    monkeypatch.setenv("AI_MODEL_BASE_URLS", stub.base_url)
    monkeypatch.setenv("AI_HTTP_POOL_ENABLED", "1")
    shared_http_pool().reset()
    caplog.set_level(logging.INFO, logger="app.telemetry")
    try:
        gw_a = ModelGateway(_resolved(stub.base_url, model_id="model-a", api_key="sk-alpha-111", version=1))
        with stage_scope("g03-sync-a", "model_test"):
            assert gw_a.complete("Respond with OK only.", "ping", probe=True) == "OK"
        gw_a.close()

        gw_b = ModelGateway(
            _resolved(
                stub.base_url,
                model_id="model-b",
                api_key="sk-beta-222",
                config_id="22222222-2222-4222-8222-222222222222",
                version=2,
            )
        )
        with stage_scope("g03-sync-b", "model_test"):
            assert gw_b.complete("Respond with OK only.", "ping", probe=True) == "OK"
        gw_b.close()

        assert len(stub.records) == 2
        assert stub.records[0]["conn_id"] == stub.records[1]["conn_id"], "Expected TCP keep-alive reuse"
        assert stub.records[0]["auth"] == "Bearer sk-alpha-111"
        assert stub.records[0]["model"] == "model-a"
        assert stub.records[1]["auth"] == "Bearer sk-beta-222"
        assert stub.records[1]["model"] == "model-b"
        assert stub.records[1]["cookie"] == "", "Upstream Set-Cookie must never leak across requests"

        attempts = [
            json.loads(r.getMessage()[len("m7_trace ") :])
            for r in caplog.records
            if r.getMessage().startswith("m7_trace ")
        ]
        http_attempts = [a for a in attempts if a["event"] == "ai_http_attempt"]
        assert http_attempts[0]["reused_connection"] is False
        assert http_attempts[1]["reused_connection"] is True
        assert http_attempts[1]["connect_ms"] == 0.0

        # Ensure secrets never enter telemetry logs
        raw_logs = "\n".join(r.getMessage() for r in caplog.records)
        assert "sk-alpha-111" not in raw_logs
        assert "sk-beta-222" not in raw_logs
    finally:
        shared_http_pool().reset()
        stub.close()


def test_async_pool_g03_reuses_conn_rotates_key_blocks_unapproved_origin_and_drains(monkeypatch):
    stub_allowed = _KeepAliveStub(delay_s=0.05, set_cookie=True)
    stub_denied = _KeepAliveStub(set_cookie=False)
    monkeypatch.setenv("AI_MODEL_BASE_URLS", stub_allowed.base_url)
    monkeypatch.setenv("AI_HTTP_POOL_ENABLED", "1")
    monkeypatch.setenv("AI_MAX_INFLIGHT", "1")
    monkeypatch.setenv("AI_QUEUE_WAIT_SECONDS", "0.08")

    async def scenario():
        await shared_async_http_pool().areset()
        # 1. Two sequential calls to same authorized origin with different keys & models reuse TCP conn
        gw1 = ModelGateway(_resolved(stub_allowed.base_url, model_id="m-one", api_key="sk-one-aaa", version=1))
        assert await gw1.acomplete("OK", "ping", probe=True) == "OK"
        gw2 = ModelGateway(_resolved(stub_allowed.base_url, model_id="m-two", api_key="sk-two-bbb", version=2))
        assert await gw2.acomplete("OK", "ping", probe=True) == "OK"

        assert len(stub_allowed.records) == 2
        assert stub_allowed.records[0]["conn_id"] == stub_allowed.records[1]["conn_id"]
        assert stub_allowed.records[0]["auth"] == "Bearer sk-one-aaa"
        assert stub_allowed.records[1]["auth"] == "Bearer sk-two-bbb"
        assert stub_allowed.records[1]["model"] == "m-two"
        assert stub_allowed.records[1]["cookie"] == ""

        # 2. Unapproved origin is rejected before touching pool
        with pytest.raises(Unavailable):
            ModelGateway(_resolved(stub_denied.base_url, model_id="m-bad", api_key="sk-bad"))
        assert len(stub_denied.records) == 0

        # 3. Bounded concurrency (AI_MAX_INFLIGHT=1, wait=0.08s) rejects excess load cleanly
        stub_allowed.delay_s = 0.25
        task1 = asyncio.create_task(gw1.acomplete("OK", "ping", probe=True))
        await asyncio.sleep(0.03)
        with pytest.raises(Unavailable) as exc_info:
            await gw2.acomplete("OK", "ping", probe=True)
        assert exc_info.value.category == "overloaded"
        assert exc_info.value.retryable is True
        assert await task1 == "OK"
        assert shared_async_http_pool().stats()["active_inflight"] == 0

        # 4. Graceful shutdown drains in-flight request, rejects newcomers, and releases all clients
        task_drain = asyncio.create_task(gw1.acomplete("OK", "ping", probe=True))
        await asyncio.sleep(0.03)
        shutdown_task = asyncio.create_task(shared_async_http_pool().ashutdown(drain_timeout=2.0))
        await asyncio.sleep(0.02)
        with pytest.raises(Unavailable) as drain_exc:
            await gw2.acomplete("OK", "ping", probe=True)
        assert drain_exc.value.category == "shutting_down"
        assert await task_drain == "OK"
        await shutdown_task
        assert shared_async_http_pool().stats()["origins"] == 0
        assert shared_async_http_pool().stats()["active_inflight"] == 0

    try:
        asyncio.run(scenario())
    finally:
        stub_allowed.close()
        stub_denied.close()
