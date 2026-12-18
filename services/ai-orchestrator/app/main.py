from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.responses import ORJSONResponse

app = FastAPI(
    title="Forma AI Orchestrator",
    version="0.1.0",
    default_response_class=ORJSONResponse,
)


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "forma-ai-orchestrator",
        "runtime": "python3.12-fastapi-orjson",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
