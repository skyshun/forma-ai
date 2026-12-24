# Forma 插件开发指南（后端 Worker 与前端自定义视图）

Forma 支持两类安全隔离的扩展插件：**后端受控动作/同步插件（M4-3）** 与 **前端自定义视图沙箱插件（M4-4）**。两者共用 `@forma-ai/plugin-sdk` 契约，并严格遵守最小权限、版本锁定、出站限制与可审计原则。

详细底层实现亦可参阅 [后端插件治理指南](./backend-plugins.md) 与 [自定义视图沙箱指南](./view-sandbox.md)。

---

## 1. 插件类型与适用场景

| 类型 | 运行位置 | 适用场景 | 可运行官方样例 |
| --- | --- | --- | --- |
| 后端插件（`kind: "backend_worker"`） | Go Core 启动的隔离 Node 子进程（清空宿主敏感环境变量 + 硬超时强杀） | 外部系统同步、批处理转换、签名 Webhook 通知 | [examples/plugins/customer-sync/](../../examples/plugins/customer-sync/) |
| 前端自定义视图（`kind: "custom_view"`） | Web 独立源 `iframe`（`sandbox="allow-scripts"`，无 `allow-same-origin` + 严格 CSP） | 看板、日历、拓扑图、定制数据可视化 | [examples/plugins/customer-kanban/](../../examples/plugins/customer-kanban/) |

---

## 2. 开发后端 Worker 插件

### 2.1 声明版本化清单（`manifest.json`）

每个插件必须提供精确 `semver` 版本（禁止 `latest` 或通配符）、相对入口路径（禁止 `..` 与绝对路径）、权限声明与配置契约：

```json
{
  "schemaVersion": "1.0",
  "pluginKey": "customer-sync",
  "version": "1.0.0",
  "kind": "backend_worker",
  "name": "客户外部同步",
  "entryPoint": "customer-sync/worker.mjs",
  "timeoutMs": 3000,
  "permissions": ["app:customers:read"],
  "outboundHosts": ["hooks.example.com"],
  "configSchema": [
    { "key": "tagPrefix", "type": "string", "required": true },
    { "key": "apiTokenRef", "type": "secretRef", "required": true }
  ]
}
```

> **凭据规范**：`type: "secretRef"` 字段仅允许填写大写字母/数字/下划线组成的密钥引用名（如 `CRM_SYNC_TOKEN`），Go Core 会直接拒绝内联明文密钥（如 `sk-...`）。

### 2.2 编写隔离 Worker（`worker.mjs`）

借助 `@forma-ai/plugin-sdk` 的 `runWorker` 从 `stdin` 读取脱敏且已按 M4-2 行策略裁剪后的记录，并在超时前向 `stdout` 输出结构化 JSON 结果：

```js
import { runWorker } from '@forma-ai/plugin-sdk';

runWorker(async (input) => {
  const records = Array.isArray(input.records) ? input.records : [];
  return {
    total: records.length,
    tagPrefix: String(input.config.tagPrefix ?? 'crm'),
    previewNames: records.map((r) => r.full_name),
  };
});
```

### 2.3 安全与运行约束

- **零宿主密钥继承**：Go Core 启动 Worker 子进程时仅保留最小系统环境变量，过滤 `JWT_*`、`CORE_*`、`POSTGRES_*`、`REDIS_*` 等全部敏感变量。
- **M4-2 数据边界**：插件拿到的记录由 Core 经 `AuthorizePluginData` 在服务端先执行字段读写、确定性脱敏（如 `139****0001`）与参数化行过滤后再下发。
- **Webhook 出站防护**：通过 `SendWebhook` 外发时强制 HTTPS、禁止私网/回环/云元数据 IP（`127.0.0.1`、`10.0.0.0/8`、`169.254.169.254` 等）、禁止重定向绕过，并在请求头附带 `X-Forma-Signature: sha256=...` HMAC 签名。
- **生命周期治理**：新安装插件默认 `disabled`，经管理员显式启用后才允许调用；停用后拒绝新增执行，全部安装/启停/执行/外发操作写入 `forma_sys.sys_audit_logs`。

---

## 3. 开发前端自定义视图插件

### 3.1 清单与协议

自定义视图通过 `@forma-ai/plugin-sdk` 导出的受限 `postMessage` 协议与宿主 `PluginViewSandbox` 通信：

- **宿主 → 插件**：仅发送 `forma:view:init` 与 `forma:view:data`（含 `channelId`、资源元信息、已由 Core 按权限裁剪脱敏的 `rows` 与 `capabilities`）；**绝不发送** Cookie、JWT、CSRF Token 或未授权字段。
- **插件 → 宿主**：仅允许以下白名单消息类型，并必须携带正确的 `channelId`：
  - `forma:view:ready`：视图初始化就绪；
  - `forma:view:resize`：请求调整高度（宿主自动夹紧在 `[160, 1200]px`）；
  - `forma:view:intent`：仅支持 `select_record` / `filter` / `refresh` / `open_detail`，且受 `capabilities` 权限门禁校验；
  - `forma:view:error`：上报插件内部异常。

### 3.2 沙箱与 CSP 限制

- `iframe` 强制 `sandbox="allow-scripts"`（不赋予 `allow-same-origin`、`allow-top-navigation` 或 `allow-forms`），运行在浏览器不透明源（`origin === "null"`）中；
- 宿主向沙箱文档注入严格 CSP：`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'`，彻底阻断插件直连宿主 API 或外发网络请求；
- 若插件脚本抛出未捕获异常或超过启动超时阈值，`PluginViewSandbox` 自动隔离并展示降级提示，管理员可随时切回标准数据表格，标准页面不受影响。

---

## 4. 本地开发与自动化验证

```bash
# 1. 验证插件 SDK 契约与单测
pnpm --filter @forma-ai/plugin-sdk build
pnpm --filter @forma-ai/plugin-sdk typecheck
pnpm --filter @forma-ai/plugin-sdk test

# 2. 验证 Go 后端插件清单、子进程隔离、超时、Webhook 出站拦截与审计
pnpm run test:policies

# 3. 在真实无头 Chrome 中验证自定义视图沙箱、CSP 隔离与恶意探针拦截
pnpm run test:sandbox
```

## 5. 上线前检查清单

1. 清单 `version` 使用精确 semver，`entryPoint` 无路径穿越。
2. 所有密钥均使用 `secretRef`，代码与配置中无明文 Token。
3. 后端插件出站域名列入最小白名单 `outboundHosts`，并正确处理超时与幂等重试。
4. 前端视图在 `connect-src 'none'` 与不透明源下可独立渲染，不依赖宿主 Cookie/`localStorage`/DOM。
5. 已在隔离环境通过 `test:policies` 与 `test:sandbox` 回归。
