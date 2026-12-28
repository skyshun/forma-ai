# Contributing to Forma

Thank you for your interest in contributing to **Forma**!

## Development Prerequisites

- **Node.js** `>= 20.19.0` & **pnpm** `10.17.0`
- **Go** (matching `services/core-engine/go.mod`)
- **Python** `3.12` & **uv**
- **Docker** (with Compose v2) for PostgreSQL 16 (`pgvector`), Preview PostgreSQL, and Redis 7.4
- **Buf** (when modifying `contracts/proto/`)

## Core Engineering Rules

1. **Contract-First**: Any cross-service API or schema change must update `contracts/` first and regenerate clients via `pnpm run gen:contracts`, then pass `pnpm run check:contracts`.
2. **Preserve AI Guardrails**: Any new menu, module, action, or data mutation must explicitly declare its authorization boundary and AI access policy. Never bypass server-side RBAC or human approval flows.
3. **Never Commit Secrets**: Keep `.env` local. Always use `.env.example` with safe placeholder defaults.

## Local Workflow

```bash
# 1. Install workspace dependencies
pnpm install --frozen-lockfile

# 2. Start infrastructure (PostgreSQL, Preview PostgreSQL, Redis)
pnpm run dev:infra

# 3. Run typecheck, build, and unit tests
pnpm run build
pnpm run typecheck
pnpm run test
pnpm run validate:examples

# 4. Run Go and Python service tests
(cd services/core-engine && go test ./...)
(cd services/ai-orchestrator && uv run pytest -q)
```

## Submitting a Pull Request

1. Fork the repository and create a focused branch (`feat/...`, `fix/...`, `docs/...`).
2. Ensure all CI checks in `.github/workflows/verify.yml` pass locally before opening a PR.
3. Clearly describe the motivation, architectural impact, and verification commands run in the PR description.
