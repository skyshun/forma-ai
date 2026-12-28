# M3-5 Web / BFF Copilot 对话面板与复验

Copilot 面板通过同源 **Web（Nginx）→ BFF（Hono SSE）→ Python 编排 → Go Core** 串联意图路由、只读问答（ChatBI）、结构化提案生成与可信内联审批，复用 M2 审批页组件 [ProposalReview](../../apps/web/src/proposals/ProposalReview.tsx)。

## BFF SSE 与幂等恢复机制（ADR-005 / ADR-008）

- **接口清单**（见 [apps/bff/src/copilot.ts](../../apps/bff/src/copilot.ts)）：
  - `POST /api/copilot/sessions` / `GET /api/copilot/sessions/:sessionId` / `POST /api/copilot/sessions/:sessionId/close`：使用 `route` 委托管理本人会话。
  - `POST /api/copilot/sessions/:sessionId/messages`：校验 Origin、Cookie、CSRF 与必填 `Idempotency-Key`，以 `text/event-stream; charset=utf-8`（附 `X-Accel-Buffering: no` 与 `Cache-Control: no-cache, no-store, no-transform`）推送经 Zod 校验的事件：`meta`、`status`、`session`、`text`、`answer`、`proposal`、`error`、`done`。
  - `GET /api/copilot/sessions/:sessionId/turns/:turnKey`：校验当前用户归属后返回该轮已记录事件与最新可信提案，用于 SSE 断流后查询结果。
  - `POST /api/copilot/sessions/:sessionId/turns/:turnKey/cancel`：显式中止运行中轮次并释放上游请求。
- **可信审批边界**：当生成步骤返回 `proposal_id` 后，BFF 使用当前用户的人工会话调用 Core `ProposalService.GetProposal`，按共享 `ChangeProposalSchema` 校验后再推送 `proposal` 事件。BFF 绝不根据 SSE 自动批准或驳回提案。
- **断流恢复、取消与重连幂等**：
  - 同一 `(userId, sessionId, Idempotency-Key)` 仅启动一次上游编排；相同参数重连直接回放已记录事件而不重复调用模型或提交提案，不同内容复用同一键返回 `409`。
  - 前端点击“停止生成”或唯一订阅客户端断开运行中流时，BFF 立即触发 `AbortController.abort()` 取消上游 Python 请求，释放连接资源。
  - 流意外中断时，[CopilotPanel](../../apps/web/src/copilot/CopilotPanel.tsx) 提示断流并提供“查询结果”与“重连继续（复用原幂等键）”。

## Web 面板与展示卡片

- 侧边栏新增“AI 助手”入口（[App.tsx](../../apps/web/src/App.tsx)），切换查看资源页时保留当前会话与对话记录。
- [AnswerCard](../../apps/web/src/copilot/AnswerCard.tsx) 渲染只读统计的指标卡、柱状图（附可展开明细数据表）与明细表格。
- 收到可信提案后直接在对话中复用 [ProposalReview](../../apps/web/src/proposals/ProposalReview.tsx) 展示三层差异、风险、SQL 预览与确认弹窗，批准后自动刷新工作区目录与按钮。

## 复验

在仓库根目录执行 `pnpm run test:copilot`，在独立 Docker Compose 环境启动全套 6 个服务并用无头 Chrome 复验 [copilot-browser.mjs](../../scripts/copilot-browser.mjs)：

- 配置默认 Stub 模型并发布 `customers` v1 及含软删除行的测试数据；
- 在“AI 助手”发起只读统计“按客户状态统计人数。”，验证 SSE 柱状图展示 `已成交`、`潜在客户` 且不生成提案；
- 发起变更“给客户列表增加导出 Excel 按钮。”，验证可信审批卡展示且未自动批准，人工点击“批准并应用 → 确认批准”升至 v2，切回“客户管理”可见“导出 Excel”按钮；
- 验证经 Nginx + BFF 用相同 `Idempotency-Key` 重连回放不触发额外模型调用，且 `GET /turns/:key` 可查回完整结果；
- 切换只读账号验证可查询、变更被拒且零待审批提案。

## M7 受控路由优化、纯文本流式与限流反馈

- **两个独立优化开关（默认均为 `0`）**：
  - `AI_ROUTE_FASTPATH=1`（Python）：仅在 M5 超级管理员保护校验通过后，对明确的单一资源只读查询或结构变更本地跳过一次路由模型调用（省 50% 外部调用）；含糊指代、多表、读写混合或模型故障仍走原路由或明确报错，绝不切回 `rules`。
  - `AI_STREAM_TEXT=1`（Python + BFF）：路由阶段改走 `/internal/ai/sessions/:id/route/stream`，仅在确认纯文本澄清（`clarify`）后渐进推送 `text_delta` 事件（Web 按 `seq` 去重拼接，且不落盘瞬态碎片）；`query` / `change` / `refuse` 结构化 JSON 发出 **0 条 `text_delta`**，继续服务端整段校验。首条 `status` 进度事件不计入 `first_meaningful_sse_ms`。
- **首段前后停止生成与限流识别**：
  - 无论首块 `text_delta` 到达前还是到达后点击“停止生成”，[CopilotPanel](../../apps/web/src/copilot/CopilotPanel.tsx) 均立即中止客户端流并调用 `/cancel`，BFF 级联中止 Python 与 Go `StreamComplete` 上游连接，落入唯一 `cancelled` 终态，同 `Idempotency-Key` 重连 0 重复提交。
  - BFF 向 Python 透传 `x-turn-deadline-ms` 与 `x-turn-key`（由 Go 网关取多维最小截止时间）；上游限流或单用户队列饱和时返回 HTTP `429` 并映射为可识别的 `RATE_LIMITED`（`retryable: true`）错误事件。
