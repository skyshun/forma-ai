# Forma 本地开发与联调

以下为仓库根目录下的 PowerShell 命令。可先验证契约和入口，再按需启动开发环境。已验证范围见[台账](../roadmap.md)。

## 1. 工具与静态检查

Node.js ≥ 20.19，pnpm 10.17.0，Go ≥ 1.24.5，Python 3.12 与 uv 0.13.17，Buf 1.47.2 和 protoc-gen-go 1.36.6、protoc-gen-go-grpc 1.5.1，Docker 26+ 与 Compose v2。当前工作区建议先构建共享包，部分包从 dist 暴露类型。

```powershell
# 全局 pnpm 较旧时可用 corepack pnpm 代替下列 pnpm
go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.6
go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@v1.5.1
uv sync --project services/ai-orchestrator --locked --extra dev --python 3.12
pnpm install --frozen-lockfile
pnpm run check:contracts
pnpm run build
pnpm run typecheck
pnpm run test
pnpm run validate:examples
buf lint contracts/proto
node scripts/check-compose.mjs
docker compose -f deploy/docker-compose.yml config --quiet
docker compose -f deploy/docker-compose.yml --profile full config --quiet

Push-Location services/core-engine
go mod verify
go build -mod=readonly ./...
go test -mod=readonly ./...
Pop-Location
```

在 services/ai-orchestrator 目录运行 `uv run --locked --extra dev python -m pytest -q` 验证 Python。确保 Go bin 在 PATH 上，首次同步后虚拟环境应位于该服务的 .venv。

- Web、BFF、UI 和 SDK 的 test 脚本仍为占位。
- 如修改了契约，执行 `pnpm run gen:contracts` 会写入 JSON 和 Go、TS、Python 桩。`pnpm run check:contracts` 按完整文件集逐字节比较，额外的旧文件需要审核后移除。提交前同时检查 `git status --short --untracked-files=all` 与实际文件内容，详见[协议](../protocols/schema-spec.md)。
- Python 使用 uv.lock。原生应用不会因根目录有 .env 就自动继承其中的全部变量。

## 2. 模式 A · 基础设施容器与原生服务

仅在隔离开发环境使用示例配置。根目录 .env 通过命令显式提供给 Compose。Postgres 初始化脚本仅在新数据卷执行，初始化账户使用 POSTGRES_USER 和 POSTGRES_PASSWORD，固定运行角色 forma_core 与查询角色 forma_readonly 的密码分别来自 POSTGRES_CORE_PASSWORD 与 POSTGRES_READONLY_PASSWORD。使用适合 URI 的随机值。Core 的原生连接串也要对应更新。Compose 使用容器内部主机名组装，Python 不接收数据库凭据。

已有卷不会自动创建新角色或轮换密码。支持从 M0-5 的标准 0001 卷升级，先备份并确保角色与授权齐备。不要对已有卷重放初始化脚本。联调可使用独立 Compose 项目名和空卷。示例密码仅供本地使用，宿主端口默认绑定 127.0.0.1。

```powershell
node scripts/init-auth.mjs
docker compose --env-file .env -f deploy/docker-compose.yml up -d postgres redis
docker compose --env-file .env -f deploy/docker-compose.yml --profile full run --build --rm migrate
docker compose --env-file .env -f deploy/docker-compose.yml ps
```

Web、BFF、Core、Python 分别从根目录打开终端运行。默认端口如下。

```powershell
pnpm run dev:web
pnpm run dev:bff
# Core 单独终端，从根目录读取本地 .env 中的运行参数
Get-Content .env | ForEach-Object {
  if ($_ -match '^(CORE_DATABASE_URL|CORE_READONLY_DATABASE_URL|REDIS_URL|CORE_HTTP_PORT|CORE_GRPC_PORT|CORE_BFF_KEY|CORE_AI_KEY|JWT_ED25519_SEED|JWT_ISSUER|JWT_ACCESS_TTL_SECONDS)=(.+)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
  }
}
Set-Location services/core-engine
go run ./cmd/server
Set-Location services/ai-orchestrator; uv run uvicorn app.main:app --reload --port 8000
```

| 服务 | 原生开发验证 |
| --- | --- |
| Web | 打开 http://localhost:3000 查看骨架页 |
| BFF | `Invoke-RestMethod http://localhost:3001/healthz` |
| Go | `Invoke-RestMethod http://localhost:8080/healthz` 检查存活，`Invoke-RestMethod http://localhost:8080/readyz` 检查依赖，50051 提供 gRPC Health |
| Python | `Invoke-RestMethod http://localhost:8000/healthz` |
| PostgreSQL / Redis | 默认 5432 / 6379，检查容器健康状态 |

## 3. 模式 B · 全量容器联调目标

先按模式 A 准备 .env。使用独立开发环境，避免与原生服务端口冲突。完整模式会先执行一次性迁移，再启动 Core。

```powershell
docker compose --env-file .env -f deploy/docker-compose.yml --profile full up --build -d --wait
docker compose --env-file .env -f deploy/docker-compose.yml --profile full ps
docker compose --env-file .env -f deploy/docker-compose.yml --profile full down
```

先检查六个服务的状态与日志，再运行最后一行停止容器并保留命名卷。此模式下 Go 和 Python 没有映射宿主端口，内部探测需要在 Compose 网络中进行。`pnpm run up:full` 会初始化本地密钥并加载根目录 .env。管理员创建与停用见[账户与认证指南](./core-auth.md)。迁移容器正常完成时状态为 Exited (0)。

## 4. Core 启动与升级排查

- 初始化脚本仅在首次启动时创建角色、命名空间和授权。空库和旧版 0001 卷随后都走 `migrate`。默认开发配置可使用 `pnpm run db:migrate`。单独运行 Go 迁移命令时，仅向该命令传入引导账户的 `CORE_MIGRATION_DATABASE_URL`，执行 `go run ./cmd/server migrate`。
- 系统迁移脚本随二进制嵌入，按连续序号执行。历史记录保存在 `forma_sys.schema_migrations`。出现基线不符或校验和错误时核对文件与数据库结构，禁止修改已执行的脚本或手工篡改历史记录。用户和角色所属空间不一致时依据报错 ID 核对数据，修正后重跑。
- 运行时每 3 秒探测两个 PG 池、迁移历史和 Redis，单轮最多 2 秒。任一失败时 `/readyz` 返回 503，gRPC Health 空服务名返回 NOT_SERVING。此时 `/healthz` 仍能报告存活。SIGINT/SIGTERM 后停止接收新请求，最多等待 10 秒。AuthService 已提供登录、验签、权限检查和委托。其他业务处理器尚未接入。
- 在独立测试实例上配置 `FORMA_TEST_ADMIN_URL` 指向具有建库权限的引导账户，进入 services/core-engine 执行 `go test -count=1 -v ./migrations ./internal/platform ./internal/gateway`。迁移测试使用独立临时库并在结束时清理，未指定变量时跳过 PostgreSQL 集成用例。
