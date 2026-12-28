# M7-04 · 路由快速路径与受控流式输出独立开关评估报告（G04 / G05）

生成时间：2026-12-26T06:28:44.722Z ｜ 基线：`e5c92ceee7f94123f4b328ddf9b7b05fc1a8b5e1` ｜ 模型桩：首块 120 ms + 尾块 280 ms（单次模型往返 ~400 ms）

## 1. 四组独立开关对照结果（模型调用数 / 首个有效 SSE ms / 总耗时 ms）

| 开关组合 | 澄清（`clarify`） | 只读查询（`query`） | 变更提案（`change`） | 含糊指代调用数 | M5 超管拒绝调用数 |
|---|---|---|---|---:|---:|
| `off_off` (fastpath=0, stream=0) | 1 / 588.1 ms (text) / 588.3 ms | 2 / 937 ms / 937.1 ms | 2 / 963.1 ms / 963.3 ms | 1 | 0 |
| `fastpath_only` (fastpath=1, stream=0) | 1 / 594.8 ms (text) / 594.9 ms | 1 / 520.7 ms / 520.8 ms | 1 / 542.3 ms / 542.4 ms | 1 | 0 |
| `stream_only` (fastpath=0, stream=1) | 1 / 305.7 ms (text_delta) / 615.4 ms | 2 / 1295.3 ms / 1295.4 ms | 2 / 988.9 ms / 989 ms | 1 | 0 |
| `both_on` (fastpath=1, stream=1) | 1 / 302.7 ms (text_delta) / 611.2 ms | 1 / 529.2 ms / 529.3 ms | 1 / 543.2 ms / 543.3 ms | 1 | 0 |

## 2. G04 & G05 关键结论

- **独立开关隔离**：`AI_ROUTE_FASTPATH` 与 `AI_STREAM_TEXT` 默认均为 `0`（保持 A/B/C 主对照模型调用次数与输出方式完全一致），可独立开关。
- **G04 受控路由优化**：开启 `AI_ROUTE_FASTPATH=1` 后，明确的单一资源只读查询与结构变更提案均由 **2 次模型调用降至 1 次（-50%）**，端到端耗时分别减少 **416.3 ms**（query）与 **420.9 ms**（change）（完整省去一次路由往返）；同时 30 条冻结路由回归样例（`examples/demos/ai-routing/cases.json`）语义 30/30 完全一致，含糊指代（如 `给这张表加个备注字段`）仍走原路由模型（1 次调用），M5 超级管理员保护操作 0 放行（0 次模型调用），模型故障不自动切回 `rules`。
- **G05 受控流式与停止生成**：开启 `AI_STREAM_TEXT=1` 后，纯文本澄清首个有效内容事件（`text_delta`，不含初始 `status` 进度事件）由 **588.1 ms** 提前至 **305.7 ms（首段等待降低 48.0%）**；`query` 与 `change` 结构化 JSON 发出 **0 条 `text_delta`**（绝不将 JSON 片段作为命令执行）；首段前/首段后停止生成均即时中止上游并落入唯一 `cancelled` 终态，同 `Idempotency-Key` 重连 0 重复调用。

- 原始 JSON 数据：[m7-04-report.json](./m7-04-report.json)
