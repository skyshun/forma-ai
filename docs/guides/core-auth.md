# Core 账户与 gRPC 认证

适用于单租户本地开发。Core 提供认证、Registry、Proposal、CRUD RPC 和管理员命令。[Web 工作区](./web-workspace.md)通过 [BFF REST 接口](./bff-rest.md)登录和执行业务操作。

## 1. 准备本地环境

在仓库根目录运行以下命令。脚本从 .env.example 创建缺失的 .env，只为尚未设置的认证键生成随机值，不输出密钥。不要提交 .env 或分享 Compose 完整配置输出。

```powershell
node scripts/init-auth.mjs
docker compose --env-file .env -f deploy/docker-compose.yml --profile full up --build -d --wait core-engine
```

- `JWT_ED25519_SEED` 仅给 Core。`CORE_BFF_KEY` 仅给 Core 与 BFF。`CORE_AI_KEY` 仅给 Core 与 AI，原生运行时留空可禁用委托。三者均为不同的 32 字节随机值，采用 64 字符十六进制表示。
- `JWT_ISSUER` 默认 forma-core，`JWT_ACCESS_TTL_SECONDS` 默认 900，允许 1 到 3600。签名密钥变化会使之前的所有令牌失效。当前没有刷新令牌。
- 本地 gRPC 使用明文传输，原生服务默认监听 127.0.0.1，Compose 只在内部网络提供 50051。不要发布到公网。跨主机部署前需使用 TLS 保护通道并管理凭据生命周期。服务密钥不能下发到浏览器或模型。

## 2. 初始化与管理账户

以下示例适用于 PowerShell 7。管理员邮箱通过环境变量传入，密码从标准输入读取，不写入镜像或 .env。密码须为 12 至 72 个 UTF-8 字节，不含换行。首次初始化在 default 空间创建用户与 admin 角色。空间已有用户或 admin 角色时拒绝初始化，不覆盖任何密码或权限。

```powershell
$compose = @('compose','--env-file','.env','-f','deploy/docker-compose.yml','--profile','full')
$account = 'FORMA_OPERATOR_EMAIL=' + (Read-Host '管理员邮箱')
Read-Host '初始密码' -MaskInput | docker @compose exec -T -e $account core-engine /core-engine bootstrap-admin
```

默认管理员有建模、审批和通用表操作权限，敏感字段需要显式授权。如在客户演示中需要读写手机号，在首次初始化命令的 `-e $account` 后追加 `-e FORMA_ADMIN_FIELD_KEYS=customers.phone`。多个经过审核的字段键用英文逗号分隔，每个键同时授予读写权限。

运维人员可以在同一终端用以下两条命令分别禁用或启用指定账户。仅在确需改变状态时执行相应命令。

```powershell
docker @compose exec -T -e $account core-engine /core-engine disable-user
docker @compose exec -T -e $account core-engine /core-engine enable-user
```

命令需要访问 Core 容器的运维权限。原生模式下加载 Core 运行环境、设置 `FORMA_OPERATOR_EMAIL`，在 services/core-engine 使用对应的 `go run ./cmd/server bootstrap-admin` 等命令。密码同样通过管道传入。操作使用 Core 数据库角色。用户、角色、关联及成功审计在同一事务提交。

## 3. 业务调用约定

除 gRPC Health 外，每个 RPC 携带 `x-forma-service` 和 `x-forma-service-key`。服务名只允许 bff 或 ai，使用各自密钥。可传 `x-request-id`，由 8–64 个字母、数字、下划线或短横线组成，否则 Core 重新生成。BFF 要丢弃外部传入的内部身份头。

| RPC | 调用要求与结果 |
| --- | --- |
| Login | 仅 BFF，输入 email 和 password。返回 Ed25519 签名的 access_token 与 UTC expires_at。无效密码、未知或禁用账户统一拒绝 |
| VerifyToken | 仅 BFF，在请求体传 access_token，不同时传 Authorization。返回当前用户、空间、角色和授权码。无效会话返回 UNAUTHENTICATED |
| CheckPermission | 仅 BFF，带 `authorization: Bearer <access_token>`，用户和空间从会话确认。可省略 user_id、workspace_id，冲突则拒绝。权限不足返回 allowed=false |
| IssueDelegation | 仅 BFF 的人工会话。scope 为 catalog 或 propose，后者需要建模权限。返回绑定 ai 受众的短时令牌，最长 60 秒且不超过原会话有效期 |
| ListResources、GetResourceSchemas | BFF 人工会话或 AI 的 catalog 委托，携带对应 Bearer 令牌。仅能读取已授权的资源和字段。空库目录为空，已授权但不存在的资源返回 NOT_FOUND，见[读取流程](../protocols/schema-spec.md#registry-读取流程) |
| CreateProposal、CreateRollbackProposal | 提交需要建模权限。AI 的 propose 委托仅能提交普通提案，不能发起回退或获取 SQL |
| GetProposal、ApproveAndApplyProposal、RejectProposal | 仅 BFF 人工会话。建模者可读本人提案，审批人可查看本空间的提案并显式批准或驳回。见[提案执行流程](../protocols/schema-spec.md#提案执行流程) |
| ListRecords、CreateRecord、UpdateRecord、DeleteRecord | 仅 BFF 人工会话。分别检查表的 read、create、update、delete 权限。敏感字段另验读写权限，筛选与排序要求可读。见[动态记录接口](../protocols/schema-spec.md#动态记录接口) |

## 4. 授权和审计

- 签名令牌不携带可长期复用的角色快照。每次鉴权重新查询当前用户及工作区授权。撤销角色在下一次请求生效。禁用、重新启用或更新密码摘要都会递增 auth_version，旧会话与委托不会恢复。
- `app:<resource>:read/create/update/delete/export` 对应具体操作，角色可持有 `app:*:<verb>`。导出同时要求 read 和 export。`sys:schema:propose` 允许提交，`sys:schema:approve` 允许人工批准或驳回。AI 只能用 catalog 读取授权目录，或用 propose 提交提案，不能审批、驳回、直接读写业务行、回退或签发委托。
- 业务处理器须从 `gateway.FromContext` 获取主体。使用受信任元数据中的 permissionKey 调用 `AllowsField`。读取、排序、筛选、聚合与导出要求 `field:<permissionKey>:read`，新增和编辑要求对应 write。未标记字段仍需具备表权限。不要使用客户端提交的字段标记进行授权。
- 认证过程记录请求 ID、操作、用户或匿名标识、服务与结果码。账户写操作记录目标用户 ID。审计不记录密码、令牌或请求正文。运行账户不能修改或删除审计。提交、驳回和应用的成功审计随事务提交，包含提案 ID、摘要和版本。记录写入与成功审计一起提交，目标为记录 ID，审计不含字段值与过滤条件。失败审计在回滚后单独写入。

## 5. 回归测试

- 在 services/core-engine 运行 `go test -count=1 -v ./internal/gateway`。设置 `FORMA_TEST_ADMIN_URL` 指向可创建临时数据库的隔离 PostgreSQL 实例，确认 `TestGatewayIntegration` 显示 PASS。未设置时该用例会跳过。
- 在相同环境运行 `go test -count=1 -v ./internal/registry`。设置 `FORMA_TEST_REDIS_ADDR` 指向隔离的 Redis 测试实例（host:port），确认 `TestRegistryIntegration` 显示 PASS。该测试向临时数据库写入客户样例，并主动修改测试缓存。仅配置 PostgreSQL 时会跳过 Redis 断言。常规启动不自动写入样例。
- [CI 联调步骤](../../.github/workflows/verify.yml)使用[测试专用 Compose 配置](../../deploy/compose.auth-test.yml)将 Core 的 gRPC 端口映射到本机随机端口。仅在独立的空库中初始化测试管理员。普通启动无需加载此配置。
- [跨语言用例](../../services/ai-orchestrator/tests/core_auth_smoke.py)在测试进程中用生成的 Python 客户端分别模拟 BFF 和 AI，验证登录、验签、字段授权、委托提交、AI 审批拒绝、人工审批和 Registry 读取。该用例会在隔离空库创建 customers 表。CI 在 services/ai-orchestrator 显式运行 `python -m pytest -q tests/core_auth_smoke.py`，常规单测不依赖运行中的 Core。实际 AI 服务只持有自己的服务密钥。
- [迁移 0003](../../services/core-engine/migrations/0003_identity.sql) 引入工作区内邮箱大小写无关的唯一索引。历史邮箱冲突会使迁移中止，应先由管理员核对冲突记录。
