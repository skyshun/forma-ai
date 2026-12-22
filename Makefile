.PHONY: help migrate dev-infra up down gen-contracts check-contracts validate-examples build-go test-go build-ts

COMPOSE := docker compose -f deploy/docker-compose.yml

help:
	@echo "Forma Monorepo Targets:"
	@echo "  make dev-infra         - Start PostgreSQL, preview PostgreSQL and Redis"
	@echo "  make up                - Start the full Docker Compose stack"
	@echo "  make down              - Stop all Docker Compose services"
	@echo "  make gen-contracts     - Export JSON Schemas from Zod & generate Protobuf stubs via buf"
	@echo "  make check-contracts   - Verify generated contracts have zero uncommitted drift"
	@echo "  make validate-examples - Validate all examples/schemas/* against @forma-ai/schema"
	@echo "  make build-go          - Build optimized static Go core-engine binary"
	@echo "  make test-go           - Run Go core-engine tests"
	@echo "  make build-ts          - Build all TypeScript packages & apps"

migrate:
	$(COMPOSE) --profile full run --build --rm migrate

dev-infra:
	$(COMPOSE) --profile preview up -d postgres redis preview-postgres

up:
	node scripts/init-auth.mjs
	$(COMPOSE) --env-file .env --profile full up --build -d

down:
	$(COMPOSE) --profile full down

gen-contracts:
	pnpm run gen:contracts

check-contracts:
	pnpm run check:contracts

validate-examples:
	pnpm run validate:examples

build-go:
	cd services/core-engine && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/core-engine ./cmd/server

test-go:
	cd services/core-engine && go test -race ./...

build-ts:
	pnpm -r build
