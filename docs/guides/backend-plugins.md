# 后端插件开发与治理指南（M4-3）

M4-3 提供 [`@forma-ai/plugin-sdk`](../../packages/plugin-sdk/) 与 Go Core 后端插件运行时 [`internal/plugins`](../../services/core-engine/internal/plugins/)，支持版本化清单、配置契约与密钥引用校验、Webhook 出站 SSRF 防护、隔离低权限 Worker 子进程执行、超时强杀、默认停用/启停治理与全流程审计。可运行样例归档于 [`examples/plugins/customer-sync/`](../../examples/plugins/customer-sync/)。

## 1. 系统表（0008）

[0008_plugins.sql](../../services/core-engine/migrations/0008_plugins.sql) 新增两张系统表（仅授权 `forma_core`，`forma_readonly` 与 `PUBLIC` 零权限）：

- `forma_sys.sys_plugins`：唯一键 `(workspace_id, plugin_key, version)`，保存 `kind`（`worker` / `webhook`）、清单 JSONB、规范化 SHA-256 `digest`、配置 JSONB、`status`（默认 `disabled`）与安装人 `installed_by`。
- `forma_sys.sys_webhook_endpoints`：主键 `(workspace_id, endpoint_ref)`，登记受控出站目标地址与签名密钥（不暴露于插件清单或审计日志）。

## 2. 安全边界与治理规则

- **版本清单与配置校验**：
  - SDK [manifest.ts](../../packages/plugin-sdk/src/manifest.ts) 与 Go [manifest.go](../../services/core-engine/internal/plugins/manifest.go) 双重校验精确 semver 版本、无路径穿越的 `entryPoint`、白名单能力（`read_records` / `emit_webhook` / `notify`）、超时（`100..15000 ms`）与内存上限（`32..256 MB`）。
  - 标记 `secretRef: true` 的配置字段只允许传入密钥引用名（如 `CRM_SYNC_TOKEN`），拒绝明文凭据；执行前复核清单 SHA-256 `digest` 防篡改。
- **默认停用与启停审计**：
  - 仅管理员可注册和启停插件；新安装插件默认 `disabled`，未启用或停用后调用返回 `FailedPrecondition` 并落入 `sys_audit_logs`。
- **M4-2 策略前置执行**：
  - 声明 `read_records` 能力的插件在调用前通过 `Principal.AuthorizePluginData` 经 `forma_readonly` 读取已按当前用户**行过滤与字段脱敏**的记录（上限 200 行），插件永远不接触数据库凭据、明文脱敏列或越界行。
- **隔离 Worker 与硬超时**：
  - [worker.go](../../services/core-engine/internal/plugins/worker.go) 以独立子进程运行 `worker` 插件，强制路径限制在插件根目录内、清空宿主敏感环境变量（不传递 `POSTGRES_*`、`CORE_*`、`JWT_*` 等）、注入 `NODE_OPTIONS=--max-old-space-size=<maxMemoryMb>`、限制 stdout 体积并按 `timeoutMs` 强杀超时进程返回 `DeadlineExceeded`。
- **Webhook 出站限制**：
  - [outbound.go](../../services/core-engine/internal/plugins/outbound.go) 强制 HTTPS（测试专用开关仅限隔离单测）、校验 `allowedHosts` 白名单、禁止 URL 凭据与 HTTP 重定向，并在拨号时解析 DNS 拒绝所有回环、私网、链路本地、CGNAT（`100.64.0.0/10`）与云元数据 IP（`169.254.169.254`）；出站请求附加 `X-Forma-Signature-256` HMAC-SHA256 签名。

## 3. 验证命令

```powershell
# 1. 构建并测试 @forma-ai/plugin-sdk
pnpm --filter @forma-ai/plugin-sdk build
pnpm --filter @forma-ai/plugin-sdk typecheck
pnpm --filter @forma-ai/plugin-sdk test

# 2. Go 隔离进程、超时、SSRF 与全库生命周期/策略/Webhook/审计集成验收
pnpm run test:policies
```
