import logging
import logging.handlers
import os
import queue
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import anyio
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, ORJSONResponse

from app.agents.gateway import Unavailable
from app.agents.go_gateway import use_go_model_gateway
from app.agents.pool import shared_async_http_pool, shared_http_pool
from app.exports import export_router
from app.sessions import (
    close_shared_async_grpc_channels,
    close_shared_grpc_channels,
    model_router,
    router,
)
from app.telemetry import M7TimingMiddleware

_app_logger = logging.getLogger("app")
_log_queue: queue.SimpleQueue[logging.LogRecord] = queue.SimpleQueue()
_stream_handler = logging.StreamHandler()
_stream_handler.setFormatter(logging.Formatter("%(levelname)s %(name)s %(message)s"))
_log_listener = logging.handlers.QueueListener(_log_queue, _stream_handler, respect_handler_level=True)
if not _app_logger.handlers:
    _app_logger.addHandler(logging.handlers.QueueHandler(_log_queue))
_app_logger.setLevel(logging.INFO)
_app_logger.propagate = False


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    raw_tokens = (os.getenv("AI_THREADPOOL_TOKENS") or "128").strip()
    try:
        tokens = max(8, min(512, int(raw_tokens)))
    except ValueError:
        tokens = 128
    anyio.to_thread.current_default_thread_limiter().total_tokens = tokens
    _log_listener.start()
    try:
        yield
    finally:
        await shared_async_http_pool().ashutdown(drain_timeout=10.0)
        await close_shared_async_grpc_channels()
        shared_http_pool().shutdown(drain_timeout=10.0)
        close_shared_grpc_channels()
        _log_listener.stop()


app = FastAPI(
    title="Forma AI Orchestrator",
    version="0.1.0",
    default_response_class=ORJSONResponse,
    lifespan=_lifespan,
)
app.add_middleware(M7TimingMiddleware)
app.include_router(router)
app.include_router(model_router)
app.include_router(export_router)


@app.exception_handler(Unavailable)
async def unavailable(request, exc):
    if exc.category in ("rate_limited", "queue_saturated"):
        return JSONResponse({"detail": "模型请求过于频繁，请稍后重试"}, status_code=429)
    if exc.category == "timeout":
        return JSONResponse({"detail": "模型请求超时，请稍后重试"}, status_code=504)
    if exc.category == "permission_denied":
        return JSONResponse({"detail": "没有执行该模型请求的权限"}, status_code=403)
    if exc.category == "unauthenticated":
        return JSONResponse({"detail": "会话已失效，请重新登录"}, status_code=401)
    return JSONResponse({"detail": "AI 不可用"}, status_code=503)


@app.exception_handler(RequestValidationError)
async def invalid(request, exc):
    # FastAPI's default validation response echoes untrusted input.
    return JSONResponse({"detail": "请求格式无效"}, status_code=422)


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "forma-ai-orchestrator",
        "runtime": "python3.12-fastapi-orjson",
        "model_gateway": "go" if use_go_model_gateway() else "python",
        "timestamp": datetime.now(UTC).isoformat(),
    }
