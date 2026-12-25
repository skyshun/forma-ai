import logging
from datetime import UTC, datetime

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, ORJSONResponse

from app.agents.gateway import Unavailable
from app.exports import export_router
from app.sessions import model_router, router

_app_logger = logging.getLogger("app")
if not _app_logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(levelname)s %(name)s %(message)s"))
    _app_logger.addHandler(_handler)
_app_logger.setLevel(logging.INFO)
_app_logger.propagate = False

app = FastAPI(
    title="Forma AI Orchestrator",
    version="0.1.0",
    default_response_class=ORJSONResponse,
)
app.include_router(router)
app.include_router(model_router)
app.include_router(export_router)


@app.exception_handler(Unavailable)
async def unavailable(request, exc):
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
        "timestamp": datetime.now(UTC).isoformat(),
    }
