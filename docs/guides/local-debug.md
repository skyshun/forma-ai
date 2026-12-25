# Windows 本地调试与管理后台登录

**管理后台入口为 [http://localhost:3000/](http://localhost:3000/)。** 首次使用按第 1 至 3 步操作。已有管理员时只需第 1 步和第 3 步。需要修改前端并实时查看效果时，再按第 4 步切换到 Vite。

## 1. 启动后台

先启动 Docker Desktop，使用 Linux 容器。在 Windows PowerShell 5.1 或 PowerShell 7 中执行下列命令。需要 Node.js 20.19 以上和 Docker Compose v2。首次构建需要联网下载镜像和依赖。

```powershell
Set-Location 'C:\ai-project-specs\forma-ai'
node --version
docker compose version
docker info --format '{{.ServerVersion}}'
```

看到三个版本号后，在同一窗口运行以下命令。若仓库在其他位置，替换上面的路径。

```powershell
node scripts/init-auth.mjs
if ($LASTEXITCODE -ne 0) { throw '本地配置初始化失败' }
$compose = @('compose', '--env-file', '.env', '-f', 'deploy/docker-compose.yml', '--profile', 'full')
docker @compose build migrate core-engine bff web
if ($LASTEXITCODE -ne 0) { throw '构建失败' }
docker @compose up -d --wait web
if ($LASTEXITCODE -ne 0) { throw '启动失败，请查看下方排查步骤' }
docker @compose ps -a
Invoke-RestMethod 'http://localhost:3001/healthz'
```

- 初始化脚本首次从 `.env.example` 生成根目录 `.env` 并补齐认证密钥。已有密钥会保留。请勿提交或分享 `.env`。
- 指定 `web` 后，Compose 会启动 Web、BFF、Core、主库、预演库和 Redis，并自动迁移。普通 CRUD 无需模型密钥。要从「系统管理 → 模型配置」测试连接，请用 `pnpm run up:full` 同时启动 Python 服务。见[模型配置指南](./model-settings.md)。
- `migrate` 显示 `Exited (0)` 表示迁移成功。其余服务应运行，最后一条命令应返回 `status` 为 `ok`、`service` 为 `forma-bff`。若刚启动时连接失败，等几秒再试。

下文命令沿用这个 PowerShell 窗口。重新打开终端后，先进入仓库根目录并重新执行上面的 `$compose = ...` 一行。

<a id="admin"></a>

## 2. 首次在空库创建管理员

没有预设登录账号。仅在新开发库执行一次。输入自己要使用的邮箱和密码，密码长度为 12 至 72 个 UTF-8 字节。以下命令额外授权管理员读写客户示例的手机号字段，方便稍后调试新增客户。

```powershell
$account = 'FORMA_OPERATOR_EMAIL=' + (Read-Host '管理员邮箱')
& {
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $password = Read-Host '初始密码' -AsSecureString
  [System.Net.NetworkCredential]::new('', $password).Password |
    docker @compose exec -T -e $account -e FORMA_ADMIN_FIELD_KEYS=customers.phone core-engine /core-engine bootstrap-admin
  if ($LASTEXITCODE -ne 0) { throw '管理员初始化失败，请查看上方提示' }
}
```

密码通过标准输入传入。已有用户或管理员角色时，初始化会被拒绝，请使用原账号登录。不要删除数据卷来重建账号。更多说明见[账户与认证](./core-auth.md)。

## 3. 打开管理界面并验证

```powershell
Start-Process 'http://localhost:3000/'
```

使用刚才的邮箱和密码登录。空库首次登录没有客户或订单菜单属于正常情况。在独立开发库中可以按以下步骤发布示例。

1. 打开“变更提案 → 导入草稿”，选择仓库中的 [examples/schemas/customer/data.json](../../examples/schemas/customer/data.json)。
2. 点击“提交预演”，核对资源名、变更内容和 SQL，确认后点击“批准并应用”并再次确认。这一步会在开发库建表。
3. 打开客户菜单，新增一条测试记录并刷新页面，确认记录仍在。也可用[订单示例](../../examples/schemas/order/data.json)重复操作。已发布的资源可以直接从菜单进入。

按 **F12** 打开浏览器开发者工具，在“网络”中筛选 `/api/`，检查登录和业务请求的状态码。只看组件外观可打开[组件预览](http://localhost:3000/?preview=1)，该页面不读取后台数据。

## 4. 可选，修改前端并自动刷新

保留第 1 步启动的后端。以下命令只停止占用 3000 端口的 Web 容器，再在本机启动 Vite。需安装 pnpm 10.17.0，首次运行或依赖变更时执行安装与构建。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @forma-ai/schema build
pnpm --filter @forma-ai/ui build
docker @compose stop web
pnpm run dev:web
```

保持终端运行，刷新 [http://localhost:3000/](http://localhost:3000/)。修改 `apps/web/src` 后保存即可查看效果。修改共享包时需重新构建对应包。Vite 默认将 `/api` 代理到本机 3001 端口。若要在 Go 或 BFF 中打断点，先按第 5 步停止容器，再按[本地开发指南的模式 A](./local-development.md)分别启动原生服务。

若继续使用全量容器（模式 B），日常只改了单个模块时也可直接用 `--no-deps <服务名>` 局部重建（完整服务清单见[模式 B 局部按需重建](./local-development.md#模式-b--局部按需重建服务清单与常用命令)）：

```powershell
# 只重建前端：
docker @compose build web
docker @compose up -d --no-deps web
# 只重建 BFF（并刷新 Nginx 上游解析，避免 502）：
docker @compose build bff
docker @compose up -d --no-deps bff
docker @compose exec -T web nginx -s reload
# 只重建 Go Core（如有新迁移先跑 migrate）或 Python AI：
docker @compose build migrate core-engine
docker @compose run --rm --no-deps migrate
docker @compose up -d --no-deps core-engine
docker @compose build ai-orchestrator
docker @compose up -d --no-deps ai-orchestrator
```

## 5. 停止与再次启动

若正在运行 Vite，先按 **Ctrl+C**。结束调试时执行下面的命令，保留主库和 Redis 数据卷。

```powershell
docker @compose down
```

下次按第 1 步启动，直接用原账号登录。若刚退出 Vite 且后端仍在运行，可执行 `docker @compose up --build -d --wait web` 恢复容器版前端。

## 快速排查

| 现象 | 处理 |
| --- | --- |
| 无法连接 Docker | 等 Docker Desktop 引擎启动，再执行第 1 步的版本检查 |
| 端口被占用 | 默认需要 3000、3001、5432、55432、6379。用下方命令查占用，避免同时启动两套服务 |
| 登录或提交时提示来源错误 | 使用 `http://localhost:3000`，与 `.env` 的 `BFF_ORIGIN` 保持一致。检查 Vite 是否换到了其他端口 |
| 登录后没有资源或无法新增客户 | 先“刷新目录”，确认提案已批准并核对当前账号的 `customers.phone` 权限，详见[工作区指南](./web-workspace.md) |
| 页面打不开、请求返回 502 或迁移失败 | 检查容器状态和下列日志。旧数据卷的密码不会随 `.env` 自动更新，参见[启动与升级排查](./local-development.md) |
| 升级后 migrate 退出码为 0，Core 却持续不健康 | 确认已构建最新 migrate 镜像。在主库健康时运行 `docker @compose run --build --rm --no-deps migrate`，成功后重试 `pnpm run up:full`。保留原数据卷和主密钥 |

```powershell
Get-NetTCPConnection -State Listen -LocalPort 3000,3001,5432,55432,6379 -ErrorAction SilentlyContinue |
  Select-Object LocalAddress,LocalPort,OwningProcess
docker @compose ps -a
docker @compose logs --tail 50 web bff core-engine migrate
```
