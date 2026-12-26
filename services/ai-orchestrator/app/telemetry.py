"""Sanitized M7-01 stage and outbound HTTP attempt telemetry.

Only allow-listed identifiers, status codes, token counts and monotonic timings
are emitted. Prompts, chat bodies, model responses, cookies, JWTs and API keys
must never enter this module.
"""

from __future__ import annotations

import json
import logging
import time
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import grpc
import httpx
from fastapi import HTTPException

logger = logging.getLogger("app.telemetry")

_ASGI_RECEIVED_PERF: ContextVar[float | None] = ContextVar("m7_asgi_received_perf", default=None)
_ASGI_REQUEST_ID: ContextVar[str] = ContextVar("m7_asgi_request_id", default="")
_ASGI_STAGE_EMITTED: ContextVar[list[bool] | None] = ContextVar("m7_asgi_stage_emitted", default=None)
_STAGE_TRACE: ContextVar[StageTrace | None] = ContextVar("m7_stage_trace", default=None)
_ATTEMPT_HOOKS: ContextVar[
    tuple[Callable[[], AttemptMetrics], Callable[[AttemptMetrics], None]] | None
] = ContextVar("m7_attempt_hooks", default=None)


@contextmanager
def bind_attempt_hooks(
    new_attempt: Callable[[], AttemptMetrics],
    on_attempt: Callable[[AttemptMetrics], None],
) -> Iterator[None]:
    """Bind per-call attempt metric callbacks for shared pooled HTTP transports."""
    token = _ATTEMPT_HOOKS.set((new_attempt, on_attempt))
    try:
        yield
    finally:
        _ATTEMPT_HOOKS.reset(token)


def round_ms(seconds: float | None) -> float | None:
    if seconds is None:
        return None
    return round(max(0.0, seconds) * 1000.0, 3)


def emit_trace(event: str, **fields: Any) -> dict[str, Any]:
    """Emit a single-line sanitized JSON trace event."""
    record: dict[str, Any] = {
        "ts": datetime.now(UTC).isoformat(),
        "service": "ai",
        "event": event,
    }
    for key, value in fields.items():
        if isinstance(value, float):
            record[key] = round(value, 3)
        else:
            record[key] = value
    logger.info("m7_trace %s", json.dumps(record, ensure_ascii=False, separators=(",", ":")))
    return record


@dataclass
class AttemptMetrics:
    request_id: str
    stage: str
    session_id: str
    attempt: int
    http_attempt: int
    config_id: str
    config_version: int
    model_id: str
    protocol: str
    compat_fallback: bool = False
    dns_ms: float | None = None
    connect_ms: float | None = None
    tls_ms: float | None = None
    reused_connection: bool | None = None
    first_byte_ms: float | None = None
    first_chunk_ms: float | None = None
    upstream_ms: float | None = None
    parse_ms: float | None = None
    total_ms: float | None = None
    http_status: int | None = None
    outcome: str = "ok"
    error_code: str = ""
    retryable: bool = False
    finish_reason: str = ""
    usage_known: bool = False
    input_tokens: int | None = None
    output_tokens: int | None = None
    total_tokens: int | None = None
    _started_perf: float = field(default_factory=time.perf_counter, repr=False)
    _emitted: bool = field(default=False, repr=False)

    def emit(self) -> dict[str, Any]:
        if self._emitted:
            return {}
        self._emitted = True
        if self.total_ms is None:
            self.total_ms = round_ms(time.perf_counter() - self._started_perf)
        return emit_trace(
            "ai_http_attempt",
            request_id=self.request_id,
            stage=self.stage,
            session_id=self.session_id,
            attempt=self.attempt,
            http_attempt=self.http_attempt,
            compat_fallback=self.compat_fallback,
            config_id=self.config_id,
            config_version=self.config_version,
            model_id=self.model_id,
            protocol=self.protocol,
            dns_ms=self.dns_ms,
            connect_ms=self.connect_ms,
            tls_ms=self.tls_ms,
            reused_connection=self.reused_connection,
            first_byte_ms=self.first_byte_ms,
            first_chunk_ms=self.first_chunk_ms,
            upstream_ms=self.upstream_ms,
            parse_ms=self.parse_ms,
            total_ms=self.total_ms,
            http_status=self.http_status,
            outcome=self.outcome,
            error_code=self.error_code,
            retryable=self.retryable,
            finish_reason=self.finish_reason,
            usage_known=self.usage_known,
            input_tokens=self.input_tokens,
            output_tokens=self.output_tokens,
            total_tokens=self.total_tokens,
        )


@dataclass
class StageTrace:
    request_id: str
    stage: str
    session_id: str = ""
    asgi_received_perf: float | None = None
    handler_started_perf: float = field(default_factory=time.perf_counter)
    queue_ms: float | None = None
    core_prepare_ms: float = 0.0
    model_ms: float = 0.0
    validate_ms: float = 0.0
    core_commit_ms: float = 0.0
    model_calls: int = 0
    http_attempts: int = 0
    repair_attempts: int = 0
    route_fastpath: bool = False
    stream_text: bool = False
    config_id: str = ""
    config_version: int = 0
    model_id: str = ""
    intent: str = ""
    resource: str = ""
    revision: int = 0
    outcome: str = "ok"
    error_code: str = ""
    _usage_known_all: bool = True
    _usage_seen: bool = False
    _input_tokens: int = 0
    _output_tokens: int = 0
    _total_tokens: int = 0
    _emitted: bool = False

    def __post_init__(self) -> None:
        if self.asgi_received_perf is not None:
            self.queue_ms = round_ms(self.handler_started_perf - self.asgi_received_perf)

    def bind_model(self, config_id: str, config_version: int, model_id: str) -> None:
        self.config_id = config_id
        self.config_version = config_version
        self.model_id = model_id

    def next_model_call(self) -> int:
        self.model_calls += 1
        return self.model_calls

    def next_http_attempt(self) -> int:
        self.http_attempts += 1
        return self.http_attempts

    def add_core_prepare(self, seconds: float) -> None:
        self.core_prepare_ms += max(0.0, seconds) * 1000.0

    def add_core_commit(self, seconds: float) -> None:
        self.core_commit_ms += max(0.0, seconds) * 1000.0

    def add_model(self, seconds: float) -> None:
        self.model_ms += max(0.0, seconds) * 1000.0

    def add_validate(self, seconds: float) -> None:
        self.validate_ms += max(0.0, seconds) * 1000.0

    def record_usage(self, usage: dict[str, int] | None) -> None:
        self._usage_seen = True
        if usage is None:
            self._usage_known_all = False
            return
        self._input_tokens += usage["input"]
        self._output_tokens += usage["output"]
        self._total_tokens += usage["total"]

    def emit(self) -> dict[str, Any]:
        if self._emitted:
            return {}
        self._emitted = True
        emitted_flag = _ASGI_STAGE_EMITTED.get()
        if emitted_flag is not None:
            emitted_flag[0] = True
        base_perf = self.asgi_received_perf if self.asgi_received_perf is not None else self.handler_started_perf
        total_ms = round_ms(time.perf_counter() - base_perf)
        usage_known = self._usage_seen and self._usage_known_all
        return emit_trace(
            "ai_stage",
            request_id=self.request_id,
            stage=self.stage,
            session_id=self.session_id,
            config_id=self.config_id,
            config_version=self.config_version,
            model_id=self.model_id,
            queue_ms=self.queue_ms,
            core_prepare_ms=round(self.core_prepare_ms, 3),
            model_ms=round(self.model_ms, 3),
            validate_ms=round(self.validate_ms, 3),
            core_commit_ms=round(self.core_commit_ms, 3),
            total_ms=total_ms,
            model_calls=self.model_calls,
            http_attempts=self.http_attempts,
            repair_attempts=self.repair_attempts,
            route_fastpath=self.route_fastpath,
            stream_text=self.stream_text,
            usage_known=usage_known,
            input_tokens=self._input_tokens if usage_known else None,
            output_tokens=self._output_tokens if usage_known else None,
            total_tokens=self._total_tokens if usage_known else None,
            intent=self.intent,
            resource=self.resource,
            revision=self.revision,
            outcome=self.outcome,
            error_code=self.error_code,
        )


def current_stage() -> StageTrace | None:
    return _STAGE_TRACE.get()


def current_request_id() -> str:
    stage = _STAGE_TRACE.get()
    if stage is not None and stage.request_id:
        return stage.request_id
    return _ASGI_REQUEST_ID.get()


@contextmanager
def stage_scope(request_id: str, stage: str, session_id: str = "") -> Iterator[StageTrace]:
    trace = StageTrace(
        request_id=request_id or _ASGI_REQUEST_ID.get(),
        stage=stage,
        session_id=session_id,
        asgi_received_perf=_ASGI_RECEIVED_PERF.get(),
    )
    token = _STAGE_TRACE.set(trace)
    try:
        yield trace
    except HTTPException as exc:
        trace.outcome = "error"
        trace.error_code = f"http_{exc.status_code}"
        raise
    except grpc.RpcError as exc:
        code = exc.code()
        if code == grpc.StatusCode.CANCELLED:
            trace.outcome = "cancelled"
        elif code == grpc.StatusCode.DEADLINE_EXCEEDED:
            trace.outcome = "timeout"
        else:
            trace.outcome = "error"
        trace.error_code = f"grpc_{code.name.lower()}"
        raise
    except BaseException as exc:
        category = getattr(exc, "category", "")
        if isinstance(exc, Exception) and category:
            trace.outcome = "timeout" if category == "deadline" else "error"
            trace.error_code = str(category)
        elif not isinstance(exc, Exception):
            trace.outcome = "cancelled"
            trace.error_code = "cancelled"
        else:
            trace.outcome = "error"
            trace.error_code = type(exc).__name__
        raise
    finally:
        trace.emit()
        _STAGE_TRACE.reset(token)


class _TracingByteStream(httpx.SyncByteStream):
    def __init__(self, inner: httpx.SyncByteStream, metrics: AttemptMetrics) -> None:
        self._inner = inner
        self._metrics = metrics
        self._closed = False

    def __iter__(self) -> Iterator[bytes]:
        try:
            for chunk in self._inner:
                if chunk and self._metrics.first_chunk_ms is None:
                    self._metrics.first_chunk_ms = round_ms(
                        time.perf_counter() - self._metrics._started_perf
                    )
                yield chunk
        finally:
            if self._metrics.upstream_ms is None:
                self._metrics.upstream_ms = round_ms(
                    time.perf_counter() - self._metrics._started_perf
                )

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            if self._metrics.upstream_ms is None:
                self._metrics.upstream_ms = round_ms(
                    time.perf_counter() - self._metrics._started_perf
                )
            self._inner.close()


class TracingTransport(httpx.BaseTransport):
    """Wraps httpx.HTTPTransport to measure TCP/TLS/TTFB/body timings per actual HTTP attempt.

    Delegates directly to httpx.HTTPTransport.handle_request so existing test
    monkeypatches on httpx.HTTPTransport.handle_request keep working unchanged.
    """

    def __init__(
        self,
        inner: httpx.HTTPTransport,
        new_attempt: Callable[[], AttemptMetrics] | None = None,
        on_attempt: Callable[[AttemptMetrics], None] | None = None,
    ) -> None:
        self._inner = inner
        self._new_attempt = new_attempt
        self._on_attempt = on_attempt

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        hooks = _ATTEMPT_HOOKS.get()
        if hooks is not None:
            new_attempt, on_attempt = hooks
        elif self._new_attempt is not None and self._on_attempt is not None:
            new_attempt, on_attempt = self._new_attempt, self._on_attempt
        else:
            return self._inner.handle_request(request)
        metrics = new_attempt()
        on_attempt(metrics)
        started = metrics._started_perf
        tcp_started: float | None = None
        tls_started: float | None = None
        saw_tcp = False
        saw_pool_trace = False

        existing_trace = request.extensions.get("trace")

        def trace_hook(event_name: str, info: dict[str, Any]) -> None:
            nonlocal tcp_started, tls_started, saw_tcp, saw_pool_trace
            now = time.perf_counter()
            if event_name == "connection.connect_tcp.started":
                saw_tcp = True
                saw_pool_trace = True
                tcp_started = now
            elif event_name == "connection.connect_tcp.complete":
                saw_pool_trace = True
                if tcp_started is not None:
                    metrics.connect_ms = round_ms(now - tcp_started)
            elif event_name == "connection.start_tls.started":
                tls_started = now
            elif event_name == "connection.start_tls.complete":
                if tls_started is not None:
                    metrics.tls_ms = round_ms(now - tls_started)
            elif event_name in (
                "http11.send_request_headers.started",
                "http2.send_request_headers.started",
            ):
                saw_pool_trace = True
            elif (
                event_name
                in (
                    "http11.receive_response_headers.complete",
                    "http2.receive_response_headers.complete",
                )
                and metrics.first_byte_ms is None
            ):
                metrics.first_byte_ms = round_ms(now - started)
            if callable(existing_trace):
                existing_trace(event_name, info)

        request.extensions["trace"] = trace_hook
        try:
            response = self._inner.handle_request(request)
        except httpx.TransportError as exc:
            metrics.upstream_ms = round_ms(time.perf_counter() - started)
            if saw_pool_trace:
                metrics.reused_connection = not saw_tcp
                if not saw_tcp and metrics.connect_ms is None:
                    metrics.connect_ms = 0.0
            metrics.outcome = "transport_error"
            metrics.error_code = type(exc).__name__
            metrics.retryable = True
            metrics.emit()
            raise
        except BaseException:
            metrics.upstream_ms = round_ms(time.perf_counter() - started)
            metrics.outcome = "cancelled"
            metrics.error_code = "cancelled"
            metrics.emit()
            raise

        metrics.http_status = response.status_code
        if saw_pool_trace:
            metrics.reused_connection = not saw_tcp
            if not saw_tcp and metrics.connect_ms is None:
                metrics.connect_ms = 0.0
        if metrics.first_byte_ms is None:
            metrics.first_byte_ms = round_ms(time.perf_counter() - started)
        if response.is_stream_consumed:
            metrics.upstream_ms = round_ms(time.perf_counter() - started)
            if metrics.first_chunk_ms is None:
                metrics.first_chunk_ms = metrics.upstream_ms
            return response

        return httpx.Response(
            status_code=response.status_code,
            headers=response.headers,
            stream=_TracingByteStream(response.stream, metrics),
            extensions=response.extensions,
            request=request,
        )

    def close(self) -> None:
        self._inner.close()


class _AsyncTracingByteStream(httpx.AsyncByteStream):
    def __init__(self, inner: httpx.AsyncByteStream, metrics: AttemptMetrics) -> None:
        self._inner = inner
        self._metrics = metrics
        self._closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        try:
            async for chunk in self._inner:
                if chunk and self._metrics.first_chunk_ms is None:
                    self._metrics.first_chunk_ms = round_ms(
                        time.perf_counter() - self._metrics._started_perf
                    )
                yield chunk
        finally:
            if self._metrics.upstream_ms is None:
                self._metrics.upstream_ms = round_ms(
                    time.perf_counter() - self._metrics._started_perf
                )

    async def aclose(self) -> None:
        if not self._closed:
            self._closed = True
            if self._metrics.upstream_ms is None:
                self._metrics.upstream_ms = round_ms(
                    time.perf_counter() - self._metrics._started_perf
                )
            await self._inner.aclose()


class AsyncTracingTransport(httpx.AsyncBaseTransport):
    """Wraps httpx.AsyncHTTPTransport to measure TCP/TLS/TTFB/body timings per async HTTP attempt."""

    def __init__(self, inner: httpx.AsyncHTTPTransport) -> None:
        self._inner = inner

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        hooks = _ATTEMPT_HOOKS.get()
        if hooks is None:
            return await self._inner.handle_async_request(request)
        new_attempt, on_attempt = hooks
        metrics = new_attempt()
        on_attempt(metrics)
        started = metrics._started_perf
        tcp_started: float | None = None
        tls_started: float | None = None
        saw_tcp = False
        saw_pool_trace = False

        existing_trace = request.extensions.get("trace")

        async def trace_hook(event_name: str, info: dict[str, Any]) -> None:
            nonlocal tcp_started, tls_started, saw_tcp, saw_pool_trace
            now = time.perf_counter()
            if event_name == "connection.connect_tcp.started":
                saw_tcp = True
                saw_pool_trace = True
                tcp_started = now
            elif event_name == "connection.connect_tcp.complete":
                saw_pool_trace = True
                if tcp_started is not None:
                    metrics.connect_ms = round_ms(now - tcp_started)
            elif event_name == "connection.start_tls.started":
                tls_started = now
            elif event_name == "connection.start_tls.complete":
                if tls_started is not None:
                    metrics.tls_ms = round_ms(now - tls_started)
            elif event_name in (
                "http11.send_request_headers.started",
                "http2.send_request_headers.started",
            ):
                saw_pool_trace = True
            elif (
                event_name
                in (
                    "http11.receive_response_headers.complete",
                    "http2.receive_response_headers.complete",
                )
                and metrics.first_byte_ms is None
            ):
                metrics.first_byte_ms = round_ms(now - started)
            if callable(existing_trace):
                res = existing_trace(event_name, info)
                if hasattr(res, "__await__"):
                    await res

        request.extensions["trace"] = trace_hook
        try:
            response = await self._inner.handle_async_request(request)
        except httpx.TransportError as exc:
            metrics.upstream_ms = round_ms(time.perf_counter() - started)
            if saw_pool_trace:
                metrics.reused_connection = not saw_tcp
                if not saw_tcp and metrics.connect_ms is None:
                    metrics.connect_ms = 0.0
            metrics.outcome = "transport_error"
            metrics.error_code = type(exc).__name__
            metrics.retryable = True
            metrics.emit()
            raise
        except BaseException:
            metrics.upstream_ms = round_ms(time.perf_counter() - started)
            metrics.outcome = "cancelled"
            metrics.error_code = "cancelled"
            metrics.emit()
            raise

        metrics.http_status = response.status_code
        if saw_pool_trace:
            metrics.reused_connection = not saw_tcp
            if not saw_tcp and metrics.connect_ms is None:
                metrics.connect_ms = 0.0
        if metrics.first_byte_ms is None:
            metrics.first_byte_ms = round_ms(time.perf_counter() - started)
        if response.is_stream_consumed:
            metrics.upstream_ms = round_ms(time.perf_counter() - started)
            if metrics.first_chunk_ms is None:
                metrics.first_chunk_ms = metrics.upstream_ms
            return response

        return httpx.Response(
            status_code=response.status_code,
            headers=response.headers,
            stream=_AsyncTracingByteStream(response.stream, metrics),
            extensions=response.extensions,
            request=request,
        )

    async def aclose(self) -> None:
        await self._inner.aclose()


class M7TimingMiddleware:
    """Pure ASGI middleware capturing event-loop receipt time (for queue_ms) and cancellations."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        path = str(scope.get("path") or "")
        if not path.startswith("/internal/ai/"):
            await self.app(scope, receive, send)
            return

        req_id = ""
        for raw_key, raw_val in scope.get("headers") or ():
            if raw_key.lower() == b"x-request-id":
                req_id = raw_val.decode("ascii", errors="ignore").strip()
                break

        started = time.perf_counter()
        emitted_flag = [False]
        t_perf = _ASGI_RECEIVED_PERF.set(started)
        t_req = _ASGI_REQUEST_ID.set(req_id)
        t_flag = _ASGI_STAGE_EMITTED.set(emitted_flag)
        try:
            await self.app(scope, receive, send)
        except BaseException as exc:
            if not isinstance(exc, Exception) and not emitted_flag[0]:
                emitted_flag[0] = True
                stage = _infer_stage(path)
                emit_trace(
                    "ai_stage",
                    request_id=req_id,
                    stage=stage,
                    session_id=_infer_session_id(path),
                    config_id="",
                    config_version=0,
                    model_id="",
                    queue_ms=None,
                    core_prepare_ms=0.0,
                    model_ms=0.0,
                    validate_ms=0.0,
                    core_commit_ms=0.0,
                    total_ms=round_ms(time.perf_counter() - started),
                    model_calls=0,
                    http_attempts=0,
                    repair_attempts=0,
                    usage_known=False,
                    input_tokens=None,
                    output_tokens=None,
                    total_tokens=None,
                    intent="",
                    resource="",
                    revision=0,
                    outcome="cancelled",
                    error_code="cancelled",
                )
            raise
        finally:
            _ASGI_STAGE_EMITTED.reset(t_flag)
            _ASGI_REQUEST_ID.reset(t_req)
            _ASGI_RECEIVED_PERF.reset(t_perf)


def _infer_stage(path: str) -> str:
    if path.endswith("/test"):
        return "model_test"
    if path.endswith("/route"):
        return "route"
    if path.endswith("/query"):
        return "query"
    if path.endswith("/generate"):
        return "generate"
    return "internal"


def _infer_session_id(path: str) -> str:
    parts = path.strip("/").split("/")
    if len(parts) >= 4 and parts[0] == "internal" and parts[1] == "ai" and parts[2] == "sessions":
        return parts[3]
    return ""
