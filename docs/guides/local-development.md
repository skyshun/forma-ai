# Forma 本地开发与联调

想先登录管理后台或调试前端，请从[启动管理后台与本地调试（Windows）](./local-debug.md)开始，包含首次创建管理员、导入示例和日常启停步骤。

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

- SDK 的 test 脚本仍为占位。[UI 组件测试和预览](./ui-components.md)可独立运行。Web 测试使用 jsdom，BFF 测试启动进程内 gRPC 服务。真实 Core 联调见 [REST 指南](./bff-rest.md)和 [Web 工作区指南](./web-workspace.md)。
- 安装 Chrome 并启动 Docker 后，运行 `pnpm run test:dual` 在独立临时项目中验证客户和订单。该命令包含镜像构建、真实账号切换与审计核对，详见[双资源验收](../../examples/demos/dual-resource/)。
- 如修改了契约，执行 `pnpm run gen:contracts` 会写入 JSON 和 Go、TS、Python 桩。`pnpm run check:contracts` 按完整文件集逐字节比较，额外的旧文件需要审核后移除。提交前同时检查 `git status --short --untracked-files=all` 与实际文件内容，详见[协议](../protocols/schema-spec.md)。
- Python 使用 uv.lock。原生应用不会因根目录有 .env 就自动继承其中的全部变量。

## 2. 模式 A · 基础设施容器与原生服务

仅在隔离开发环境使用示例配置。根目录 .env 通过命令显式提供给 Compose。Postgres 初始化脚本仅在新数据卷执行，初始化账户使用 POSTGRES_USER 和 POSTGRES_PASSWORD，固定运行角色 forma_core 与查询角色 forma_readonly 的密码分别来自 POSTGRES_CORE_PASSWORD 与 POSTGRES_READONLY_PASSWORD。使用适合 URI 的随机值。Core 的原生连接串也要对应更新。Compose 使用容器内部主机名组装，Python 不接收数据库凭据。

已有卷不会自动创建新角色或轮换密码。支持从 M0-5 的标准 0001 卷升级，先备份并确保角色与授权齐备。不要对已有卷重放初始化脚本。联调可使用独立 Compose 项目名和空卷。示例密码仅供本地使用，宿主端口默认绑定 127.0.0.1。

```powershell
node scripts/init-auth.mjs
docker compose --env-file .env -f deploy/docker-compose.yml --profile preview up -d postgres redis preview-postgres
docker compose --env-file .env -f deploy/docker-compose.yml --profile full run --build --rm migrate
docker compose --env-file .env -f deploy/docker-compose.yml --profile preview ps
```

M1-4 使用独立的 `preview-postgres`，默认映射本机 55432，数据目录挂载 tmpfs。Core 通过 `CORE_PREVIEW_DATABASE_URL` 连接，仅用 `forma_preview` 角色创建事务临时表。主库和预演库的数据库名必须不同，PostgreSQL 主版本必须相同。旧 .env 若完全没有预演参数，初始化脚本会补齐本地默认值。已有自定义配置时，核对 `PREVIEW_PORT`、`PREVIEW_ADMIN_PASSWORD`、`PREVIEW_PASSWORD` 和原生连接串。示例口令仅用于隔离开发。

Web、BFF、Core、Python 分别从根目录打开终端运行。默认端口如下。

```powershell
pnpm run dev:web
# BFF 单独终端，只加载 BFF 使用的配置
Get-Content .env | ForEach-Object {
  if ($_ -match '^(BFF_PORT|BFF_ORIGIN|BFF_CORE_GRPC_ADDR|BFF_AI_HTTP_URL|CORE_BFF_KEY)=(.+)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
  }
}
pnpm run dev:bff
# Core 单独终端，从根目录读取本地 .env 中的运行参数
Get-Content .env | ForEach-Object {
  if ($_ -match '^(CORE_DATABASE_URL|CORE_PREVIEW_DATABASE_URL|CORE_READONLY_DATABASE_URL|REDIS_URL|CORE_HTTP_PORT|CORE_GRPC_PORT|CORE_BFF_KEY|CORE_AI_KEY|CORE_MODEL_KEY|AI_MODEL_BASE_URLS|JWT_ED25519_SEED|JWT_ISSUER|JWT_ACCESS_TTL_SECONDS)=(.+)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
  }
}
Set-Location services/core-engine
go run ./cmd/server
# AI 单独终端，从根目录启动，不传递 Core 模型主密钥
Get-Content .env | ForEach-Object {
  if ($_ -match '^(AI_CORE_GRPC_ADDR|CORE_AI_KEY|AI_ROUTER_MODE|AI_MODEL_BASE_URLS)=(.+)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
  }
}
Set-Location services/ai-orchestrator
uv run uvicorn app.main:app --reload --port 8000
```

| 服务 | 原生开发验证 |
| --- | --- |
| Web | 打开 [工作区](http://localhost:3000/) 登录，或使用[本地组件预览](http://localhost:3000/?preview=1) |
| BFF | `Invoke-RestMethod http://localhost:3001/healthz` |
| Go | `Invoke-RestMethod http://localhost:8080/healthz` 检查存活，`Invoke-RestMethod http://localhost:8080/readyz` 检查依赖，50051 提供 gRPC Health |
| Python | `Invoke-RestMethod http://localhost:8000/healthz` |
| PostgreSQL / Redis | 默认 5432 / 6379，检查容器健康状态 |

## 3. 模式 B · 全量容器联调

使用独立开发环境，避免与原生服务端口冲突。以下命令从仓库根目录初始化本地配置，执行一次性迁移并启动所有服务。

```powershell
node scripts/init-auth.mjs
$compose = @('compose', '--env-file', '.env', '-f', 'deploy/docker-compose.yml', '--profile', 'full')
docker @compose build migrate core-engine ai-orchestrator bff web
docker @compose up -d --wait
docker @compose ps -a
Start-Process 'http://localhost:3000/'
```

> 说明：将 `build` 与 `up` 分两步执行（而非单条 `up --build`），可避免 Docker Compose v2.38+ Bake 构建时因标签更新竞态导致首轮跳过容器重建。

首次登录请先[创建管理员](./local-debug.md#admin)。调试结束后再单独执行以下命令。

```powershell
docker compose --env-file .env -f deploy/docker-compose.yml --profile full down
```

停止后保留主库和 Redis 的命名卷。预演库为临时实例。此模式下 Go 和 Python 没有映射宿主端口，内部探测需要在 Compose 网络中进行。`pnpm run up:full` 会初始化本地密钥并加载根目录 .env。管理员创建与停用见[账户与认证指南](./core-auth.md)。迁移容器正常完成时状态为 Exited (0)。

### 模式 B · 局部按需重建（服务清单与常用命令）

服务已在模式 B 运行时，如果只修改了某一个模块，无需全量重建全部镜像，可直接用 `--no-deps <服务名>` 仅重建受影响的容器（数据卷保持不变）。

| 服务名 | 对应代码目录 | 何时需要重建 | 宿主端口 |
| --- | --- | --- | --- |
| `web` | `apps/web`、`packages/ui`、`packages/schema` | 修改前端页面、样式或共享 UI/Schema | `3000` |
| `bff` | `apps/bff`、`packages/schema` | 修改 BFF 路由、参数校验或错误映射 | `3001` |
| `core-engine` | `services/core-engine` | 修改 Go Core 业务逻辑、权限、策略、审计或 RPC | 仅容器内（`8080`/`50051`） |
| `ai-orchestrator` | `services/ai-orchestrator` | 修改 Python AI 路由、能力目录、问答或导出逻辑 | 仅容器内（`8000`） |
| `migrate` | `services/core-engine/migrations/*.sql` | 新增数据库迁移 SQL 时先单独执行一次 | 一次性任务（正常退出 `Exited (0)`） |
| `postgres` / `preview-postgres` / `redis` | 基础设施镜像 | 日常代码开发**无需重启或重建** | `5432` / `55432` / `6379` |

在仓库根目录执行（先定义 `$compose` 简化命令；均采用“先 `build` 再 `up`”确保一次稳定重建）：

```powershell
$compose = @('compose', '--env-file', '.env', '-f', 'deploy/docker-compose.yml', '--profile', 'full')

# 1. 只改了前端页面（apps/web 或 packages/ui）
docker @compose build web
docker @compose up -d --no-deps web

# 2. 只改了 BFF（apps/bff）；重建后 reload 一下 web 的 Nginx，避免缓存旧 bff 容器 IP 报 502
docker @compose build bff
docker @compose up -d --no-deps bff
docker @compose exec -T web nginx -s reload

# 3. 只改了 Go Core（services/core-engine）
# 若本次新增了 SQL 迁移文件，先构建并执行一次迁移：
docker @compose build migrate core-engine
docker @compose run --rm --no-deps migrate
docker @compose up -d --no-deps core-engine

# 4. 只改了 Python AI（services/ai-orchestrator）
docker @compose build ai-orchestrator
docker @compose up -d --no-deps ai-orchestrator

# 5. 同时改了多个服务或修改了契约（contracts/proto）：先生成契约再直接全量构建并重建更省心
pnpm run gen:contracts
docker @compose build migrate core-engine ai-orchestrator bff web
docker @compose up -d --wait
```

> 提示：如果修改涉及 `contracts/proto`、`packages/schema` 或多个后端与前端服务，直接跑一次全量 `build` + `up -d --wait`（或 `pnpm run up:full`）最稳妥，会自动处理 `migrate` 与服务依赖顺序。

## 4. Core 启动与升级排查

- 初始化脚本仅在首次启动时创建角色、命名空间和授权。空库和旧版 0001 卷随后都走 `migrate`。默认开发配置可使用 `pnpm run db:migrate`。单独运行 Go 迁移命令时，仅向该命令传入引导账户的 `CORE_MIGRATION_DATABASE_URL`，执行 `go run ./cmd/server migrate`。
- 系统迁移脚本随二进制嵌入，按连续序号执行。历史记录保存在 `forma_sys.schema_migrations`。出现基线不符或校验和错误时核对文件与数据库结构，禁止修改已执行的脚本或手工篡改历史记录。用户和角色所属空间不一致时依据报错 ID 核对数据，修正后重跑。
- 运行时每 3 秒探测主库、只读和预演三个 PG 连接池、迁移历史和 Redis，单轮最多 2 秒。任一失败时 `/readyz` 返回 503，gRPC Health 空服务名返回 NOT_SERVING。此时 `/healthz` 仍能报告存活。SIGINT/SIGTERM 后停止接收新请求，最多等待 10 秒。已接入 AuthService、RegistryService、ProposalService 和 CrudService。
- 在独立测试实例上配置 `FORMA_TEST_ADMIN_URL` 指向具有建库权限的引导账户，`FORMA_TEST_REDIS_ADDR` 指向测试 Redis。进入 services/core-engine 执行 `go test -count=1 -v ./migrations ./internal/platform ./internal/gateway ./internal/registry ./internal/ddl ./internal/proposal ./internal/crud`。未指定变量时跳过 PostgreSQL 集成用例。`TestProposalIntegration` 会创建两个临时数据库，在同一测试中验证隔离预演、并发确认、等锁期间撤权、失败回滚、升版、停用和恢复，结束后清理。测试包含 3 秒锁等待与 15 秒语句超时，`-short` 会跳过后者。`TestCrudIntegration` 与 `TestRecordTypesAndAudit` 覆盖记录读写、并发编辑、撤权、分页、精确小数和审计回滚。
