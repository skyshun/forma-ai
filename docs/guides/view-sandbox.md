# Web 自定义视图沙箱指南（M4-4）

M4-4 在 Web 端提供独立源 `sandbox iframe` 自定义视图容器 [`PluginViewSandbox`](../../apps/web/src/sandbox/PluginViewSandbox.tsx)、严格源与消息通道校验 [`protocol.ts`](../../apps/web/src/sandbox/protocol.ts)、[`@forma-ai/plugin-sdk`](../../packages/plugin-sdk/src/view-sandbox.ts) 契约以及可运行看板样例 [`examples/plugins/customer-kanban/`](../../examples/plugins/customer-kanban/)。标准 CRUD 渲染器始终只消费元数据，插件任何故障均被隔离在独立容器内，不阻断标准数据表。

## 1. 隔离边界与安全控制

- **独立源 `sandbox="allow-scripts"`**：
  - 严格省略 `allow-same-origin`、`allow-top-navigation`、`allow-forms` 与 `allow-popups`，并附带 `referrerPolicy="no-referrer"`。
  - 内联文档运行于浏览器不透明源（`window.origin === "null"`）；外部 URL 模式通过 [validateSeparateOriginUrl](../../apps/web/src/sandbox/protocol.ts) 强制校验目标源与宿主源严格不同（优先使用 `Origin.from()`，不支持时回退 `new URL()` 严格比较）。
- **受限 CSP 与宿主安全响应头**：
  - 沙箱文档强制注入 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'">`，禁止外发 `fetch`/`XHR`、加载第三方脚本或插件对象。
  - 宿主 [apps/web/nginx.conf](../../apps/web/nginx.conf) 同步配置 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy` 与 `Content-Security-Policy`（`frame-ancestors 'none'`、`object-src 'none'`）。
- **受限消息通道与最小数据投影**：
  - 宿主通过 [sanitizeRecordsForPlugin](../../apps/web/src/sandbox/protocol.ts) 仅透传当前资源活跃字段与可见记录，绝不传递 Cookie、CSRF 令牌、会话对象或 API 客户端。
  - 入站消息依次校验 `event.source === iframe.contentWindow`、源匹配（支持 `Origin` API 钉扎不透明源）、每次挂载随机生成的 `channelId`、64 KB 体积上限与白名单消息类型（`ready` / `resize` / `select_record` / `request_refresh` / `error`），并校验 `select_record` 仅限当前页可见记录 ID，拒绝任何非法请求（如 `get_token`）。
- **故障隔离**：
  - 内置 `SandboxErrorBoundary`、启动握手超时看门狗（`bootTimeoutMs`）与插件错误回退提示；插件崩溃或挂起时自动卸载 iframe 并显示「重试加载插件」，标准 `ResourcePage` 列表、筛选、表单与工具栏保持完全可用。

## 2. 验证命令

```powershell
# 1. 构建、类型检查与全量单测（含 plugin-sdk 5/5、Web 27/27 及 sandbox.test.tsx）
pnpm run build
pnpm run typecheck
pnpm run test

# 2. 真实无头 Chrome 独立源、CSP 与消息通道隔离 E2E
pnpm run test:sandbox
```
