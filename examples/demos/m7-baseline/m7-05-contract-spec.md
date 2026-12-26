# M7-05 · Go 大模型网关内部推理契约冻结规范（G06）

冻结日期：2026-12-26 ｜ Proto 源：[core.proto](../../../contracts/proto/forma/v1/core.proto) ｜ Go 契约与校验：[contract.go](../../../services/core-engine/internal/modelgateway/contract.go) / [server.go](../../../services/core-engine/internal/modelgateway/server.go)

## 1. 服务与 RPC 边界

`forma.v1.ModelGatewayService` 独立于鉴权包 `internal/gateway` 与旧凭据管理 `ModelService`，仅面向持有合法服务密钥（`ai` 或 `ai_gateway`）与人类签发委托 JWT 的 AI 编排服务开放：

| RPC | 类型 | 模型选择 | 委托范围与权限要求 |
|---|---|---|---|
| `Complete` | Unary | 强制仅解析工作区当前启用的默认模型 | `ROUTE`→`route`；`QUERY`→`query`；`GENERATE`→`generate`+`sys:schema:propose`；`REPAIR`→`query` 或 `generate` |
| `StreamComplete` | Server Stream | 强制仅解析工作区当前启用的默认模型 | 同 `Complete`；仅当 `emit_text_deltas=true` 且 `response_format != JSON_OBJECT` 时允许发送 `text_delta` |
| `ProbeModel` | Unary | 仅接受管理员指定的 `model_config_id`（UUID） | 仅允许 `model_test` 委托且持有 `admin`/`super_admin`/`sys:model:manage`；固定探测文本 `Reply with OK.`，不携带业务消息、不重试、不改默认项 |

- **身份与零凭据边界**：`workspace_id`、`user_id`、`caller_service` 全部来自已验证的 gRPC 元数据与委托 JWT，请求正文不接受任何工作区、URL、API Key、代理或自定义供应商请求体；所有 `ModelGatewayService` 请求与响应消息均不包含 `api_key` 或任何凭据字段。
- **短事务原则**：每次调用在发起外部网络请求前通过短事务 `LockGrants` 复核实时账号状态与授权，并立即释放数据库连接；外部等待期间绝不持有数据库事务或行锁。

## 2. 流式事件、用量与截止时间约定

- **单调序号与唯一终态**：`StreamCompleteResponse.seq` 在单条流内严格自 `1` 递增；每条流有且仅有 1 个 `terminal` 事件（`DONE` / `CANCELLED` / `ERROR`），终态后禁止再发任何事件。
- **结构化输出隔离**：当 `response_format == MODEL_RESPONSE_FORMAT_JSON_OBJECT` 或 `emit_text_deltas == false` 时，`StreamSink` 强制丢弃一切 `text_delta`，仅输出 `progress` 与最终 `terminal`。
- **用量未知语义**：上游未返回用量时，`ModelUsage.status` 必须为 `MODEL_USAGE_STATUS_UNKNOWN`（令牌字段清零且禁止按 0 消耗记账）。
- **配置版本与统一截止时间**：`ModelExecutionMeta` 始终回传 `config_id`、`config_version`、`model_id`、`protocol` 与 `attempts_used`；有效截止时间取 `min(gRPC deadline, delegation expiry, correlation.deadline_ms, model.timeout_seconds, 180s)`。

## 3. 错误码映射与可重试边界

| `ModelErrorCode` | gRPC 状态码 | 可安全重试 | 说明 |
|---|---|---|---|
| `NO_DEFAULT_MODEL` / `CONFIG_INVALID` / `ENDPOINT_FORBIDDEN` / `CIRCUIT_OPEN` / `BUDGET_EXHAUSTED` | `FailedPrecondition` | 否 | 配置/出站策略/熔断/预算边界 |
| `UPSTREAM_AUTH` / `PERMISSION_DENIED` | `PermissionDenied` | 否 | 上游鉴权或委托越权 |
| `RATE_LIMITED` / `QUEUE_SATURATED` | `ResourceExhausted` | 是（尊重 `retry_after_ms`） | 上游 429 或本地限流/队列满 |
| `TIMEOUT` | `DeadlineExceeded` | 是（受剩余截止时间与尝试预算约束） | 上游或总截止时间超时 |
| `UPSTREAM_UNAVAILABLE` | `Unavailable` | 是（仅未输出且具安全条件时） | 上游 5xx 或瞬时传输错误 |
| `PROTOCOL_INVALID` | `Unavailable` | 否 | 上游返回空/畸形响应 |
| `CANCELLED` | `Canceled` | 否 | 客户端/用户取消 |

## 4. 密钥隔离与旧接口 `ResolveModel` 兼容/撤销策略（G06）

1. **灰度隔离（独立服务身份）**：新增可选服务身份 `ai_gateway`（密钥环境变量 `CORE_AI_GATEWAY_KEY`，须为独立 32 字节 Hex 密钥，不得与 `CORE_AI_KEY` / `CORE_BFF_KEY` / `CORE_MODEL_KEY` / `JWT_ED25519_SEED` 重复）。`ai_gateway` 可调用全部常规 AI 与 `ModelGatewayService` RPC，但**永久禁止调用 `ModelService.ResolveModel`**，灰度期即使旧路径仍在运行也无法获取明文 API Key。
2. **全量切换后撤销旧接口**：设置 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 后，Core 在 `gateway` 鉴权层与 `models.Server.ResolveModel` 双层直接返回 `PermissionDenied`（零解密、零明文返回），测试旧 `ai` 客户端同样无法取回密钥。
3. **默认兼容窗口**：在 M7-06 至 M7-09 完成实测决策前，`CORE_DISABLE_LEGACY_MODEL_RESOLVE` 默认为 `0`，且 `ModelGatewayService` 运行时执行器保持未启用（鉴权与契约校验后返回 `Unimplemented`），不影响现有 Python A/B 路径。
