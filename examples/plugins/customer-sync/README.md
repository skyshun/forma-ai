# customer-sync 后端插件样例（M4-3）

本样例展示基于 [`@forma-ai/plugin-sdk`](../../../packages/plugin-sdk/) 编写、由 Go Core [`internal/plugins`](../../../services/core-engine/internal/plugins/) 隔离运行的最小可运行后端 Worker 插件。

## 文件说明

- [manifest.json](./manifest.json)：版本化清单（`customer-sync@1.0.0`，`kind: "worker"`，声明 `read_records` 能力、3000 ms 超时、128 MB 内存限制与配置契约；凭据字段 `apiTokenRef` 使用 `secretRef: true` 仅允许传入密钥引用名，禁止明文凭据）。
- [worker.mjs](./worker.mjs)：通过 `runPluginWorker` 接收 Go Core 按当前用户 **M4-2 字段脱敏与行策略** 预裁剪后的记录，统计各状态人数，并校验宿主环境变量中不含数据库密码、服务密钥或 JWT 种子。

## 本地验证

```powershell
# 1. 构建并运行 SDK 单元测试
pnpm --filter @forma-ai/plugin-sdk build
pnpm --filter @forma-ai/plugin-sdk test

# 2. 单独以 stdin/stdout 试跑 Worker
'{"requestId":"demo-1","workspaceId":"default","actorId":"u1","resource":"customers","actionId":"sync","pluginKey":"customer-sync","version":"1.0.0","entryPoint":"worker.mjs","config":{"tagPrefix":"crm","apiTokenRef":"CRM_SYNC_TOKEN"},"records":[{"full_name":"甲","phone":"139****0001","status":"active"}],"timeoutMs":3000}' | node examples/plugins/customer-sync/worker.mjs

# 3. 运行 Go Core 实库集成测试（注册默认停用、启用、隔离执行、超时中止、停用拒绝、Webhook 出站限制与审计）
pnpm run test:policies
```
