# syntax=docker/dockerfile:1.7
FROM golang:1.24-alpine AS builder
WORKDIR /src/services/core-engine

COPY contracts/go.mod /src/contracts/
COPY services/core-engine/go.mod services/core-engine/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download

COPY contracts/schemas.go /src/contracts/
COPY contracts/json-schema/ /src/contracts/json-schema/
COPY services/core-engine/ ./

RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/core-engine ./cmd/server

FROM gcr.io/distroless/static-debian12:nonroot AS runtime
COPY --from=builder /out/core-engine /core-engine
EXPOSE 8080 50051
USER nonroot:nonroot
ENTRYPOINT ["/core-engine"]
