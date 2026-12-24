# customer-kanban 自定义视图插件样例（M4-4）

本样例展示运行在 [`PluginViewSandbox`](../../../apps/web/src/sandbox/PluginViewSandbox.tsx) 独立源 `sandbox="allow-scripts"` iframe 与受限 CSP 中的自定义看板视图插件。

## 安全与隔离特性

- **无 `allow-same-origin`**：iframe 处于独立不透明源（或独立跨源），无法访问宿主 `document.cookie`、`localStorage`、`window.parent.document` 或同源 BFF 会话。
- **严格 CSP**：`default-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`，禁止插件私自外发网络请求或加载外部脚本。
- **零 `innerHTML` 渲染**：[view.html](./view.html) 仅使用 `document.createElement` 与 `textContent` 构建看板卡片。
- **受限消息通道**：仅响应持有匹配 `channelId` 的 `forma:host:init` / `forma:host:data`，仅允许发送 `ready` / `resize` / `select_record` / `request_refresh` / `error`。

## 验证命令

```powershell
# 1. 前端单测（含 sandbox.test.tsx）
pnpm --filter @forma-ai/web test

# 2. 真实无头 Chrome 独立源与 CSP 隔离 E2E（验证宿主 Cookie/localStorage/fetch/伪造消息拦截与故障隔离）
pnpm run test:sandbox
```
