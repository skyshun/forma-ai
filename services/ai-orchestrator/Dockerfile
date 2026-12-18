# syntax=docker/dockerfile:1.7
FROM python:3.12-slim-bookworm AS base
WORKDIR /app

FROM base AS builder
COPY --from=ghcr.io/astral-sh/uv:0.13.17 /uv /bin/uv
COPY services/ai-orchestrator/pyproject.toml services/ai-orchestrator/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    UV_HTTP_TIMEOUT=120 UV_CONCURRENT_DOWNLOADS=4 UV_LINK_MODE=copy uv sync --locked --no-dev --no-install-project --no-python-downloads

FROM base
ENV PATH="/app/.venv/bin:$PATH" PYTHONUNBUFFERED=1
COPY --from=builder /app/.venv /app/.venv
COPY services/ai-orchestrator/app ./app
COPY services/ai-orchestrator/forma ./forma
COPY contracts/json-schema ./contracts/json-schema
RUN python -c "from forma.v1 import core_pb2_grpc; from app.main import app"
USER 65532:65532
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--loop", "uvloop", "--http", "httptools"]
