# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS builder
RUN corepack enable && corepack prepare pnpm@10.17.0 --activate
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY packages/ui/package.json packages/ui/
COPY apps/web/package.json apps/web/

RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --filter @forma-ai/web... --frozen-lockfile

COPY packages/schema packages/schema
COPY packages/ui packages/ui
COPY apps/web apps/web

RUN pnpm --filter @forma-ai/schema build && \
    pnpm --filter @forma-ai/ui build && \
    pnpm --filter @forma-ai/web build

FROM nginx:1.27-alpine AS runtime
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 3000
CMD ["nginx", "-g", "daemon off;"]
