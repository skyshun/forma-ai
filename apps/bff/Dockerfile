# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS manifests
RUN corepack enable && corepack prepare pnpm@10.17.0 --activate
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY apps/bff/package.json apps/bff/

FROM manifests AS production
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --filter @forma-ai/bff... --prod --frozen-lockfile

FROM manifests AS builder
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --filter @forma-ai/bff... --frozen-lockfile

COPY packages/schema packages/schema
COPY apps/bff apps/bff

RUN pnpm --filter @forma-ai/schema build && pnpm --filter @forma-ai/bff build

FROM node:22-alpine AS runtime
COPY --from=production /repo /repo
WORKDIR /repo/apps/bff
ENV NODE_ENV=production
COPY --from=builder /repo/packages/schema/dist /repo/packages/schema/dist
COPY --from=builder /repo/apps/bff/dist ./dist
RUN node --input-type=module -e "await Promise.all(['@hono/node-server','hono','@forma-ai/schema','@grpc/grpc-js'].map(m=>import(m)))"
EXPOSE 3001
USER node
CMD ["node", "dist/index.js"]
