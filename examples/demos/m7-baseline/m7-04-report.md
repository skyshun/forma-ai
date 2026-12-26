# M7-04 · 路由快速路径与受控流式输出独立开关评估报告（G04 / G05）

生成时间：2026-12-26T02:33:15.187Z ｜ 基线：`91d3c7434d1e1bb16d6bcda884d601a45afb5777` ｜ 模型桩：首块 120 ms + 尾块 280 ms（单次模型往返 ~400 ms）

## 1. 四组独立开关对照结果（模型调用数 / 首个有效 SSE ms / 总耗时 ms）

| 开关组合 | 澄清（`clarify`） | 只读查询（`query`） | 变更提案（`change`） | 含糊指代调用数 | M5 超管拒绝调用数 |
|---|---|---|---|---:|---:|
| `off_off` (fastpath=0, stream=0) | 1 / 634.8 ms (text) / 635 ms | 2 / 946.5 ms / 946.7 ms | 2 / 955.4 ms / 955.5 ms | 1 | 0 |
| `fastpath_only` (fastpath=1, stream=0) | 1 / 603.3 ms (text) / 603.3 ms | 1 / 507.6 ms / 507.7 ms | 1 / 538.9 ms / 539 ms | 1 | 0 |
| `stream_only` (fastpath=0, stream=1) | 1 / 282.8 ms (text_delta) / 585.7 ms | 2 / 949.5 ms / 949.6 ms | 2 / 958.8 ms / 958.8 ms | 1 | 0 |
| `both_on` (fastpath=1, stream=1) | 1 / 309.4 ms (text_delta) / 623 ms | 1 / 506.3 ms / 506.4 ms | 1 / 532.3 ms / 532.3 ms | 1 | 0 |

## 2. G04 & G05 关键结论

- **独立开关隔离**：`AI_ROUTE_FASTPATH` 与 `AI_STREAM_TEXT` 默认均为 `0`（保持 A/B/C 主对照模型调用次数与输出方式完全一致），可独立开关。
- **G04 受控路由优化**：开启 `AI_ROUTE_FASTPATH=1` 后，明确的单一资源只读查询与结构变更提案均由 **2 次模型调用降至 1 次（-50%）**，端到端耗时分别减少 **439.0 ms**（query）与 **416.5 ms**（change）（完整省去一次路由往返）；同时 30 条冻结路由回归样例（`examples/demos/ai-routing/cases.json`）语义 30/30 完全一致，含糊指代（如 `给这张表加个备注字段`）仍走原路由模型（1 次调用），M5 超级管理员保护操作 0 放行（0 次模型调用），模型故障不自动切回 `rules`。
- **G05 受控流式与停止生成**：开启 `AI_STREAM_TEXT=1` 后，纯文本澄清首个有效内容事件（`text_delta`，不含初始 `status` 进度事件）由 **634.8 ms** 提前至 **282.8 ms（首段等待降低 55.5%）**；`query` 与 `change` 结构化 JSON 发出 **0 条 `text_delta`**（绝不将 JSON 片段作为命令执行）；首段前/首段后停止生成均即时中止上游并落入唯一 `cancelled` 终态，同 `Idempotency-Key` 重连 0 重复调用。

- 原始 JSON 数据：[m7-04-report.json](./m7-04-report.json)
