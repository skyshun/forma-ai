# M7 · 分阶段灰度切流与回退全栈演练报告

生成时间：2026-12-27T14:05:11.598Z ｜ 环境：隔离全栈双 `ai-orchestrator` 池并行（`ai-primary` 仅持 `CORE_AI_KEY` 走 Python；`ai-canary` 仅持 `CORE_AI_GATEWAY_KEY` 走 Go 网关，无 `CORE_AI_KEY`）+ 真实 BFF 分流路由 + Go Core + Postgres/Redis（**未调用真实付费模型 `eval:*`**）。

## 四阶段实测结果

| 阶段 | 配置 | 核对结果 |
| --- | --- | --- |
| **Stage 1 · 隔离账号灰度** | `BFF_AI_CANARY_USER_IDS=<isolated>`, `PERCENT=0` | 隔离账号探测 + ChatBI 查询全走 Go 网关（`0` 次 `ResolveModel`、`0` 双发）；对照账号保持 primary；M5 提权对话 `0` 模型调用拒绝；G10 撤权旧令牌立即 `401` 且重登 `ai_query` 被拒；伴随 CRUD P95 `11.48 ms` |
| **Stage 2 · 稳定用户分组扩量** | `BFF_AI_CANARY_PERCENT=50` | 6 个账号两轮重复请求 100% 稳定钉住同一路径（`canary=3` / `primary=3`，零跨轮抖动） |
| **Stage 3 · 兼容期零停机回退** | `USER_IDS=""`, `PERCENT=0` | 隔离账号平滑切回 primary 池，`0` 错误 |
| **Stage 4 · 全量切流 + 撤销旧接口** | `PERCENT=100` + `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` | 全量用户走 Go 网关成功（`0` 次 `ResolveModel`）；旧 Python 池调用被永久拒绝；普通 CRUD 保持 HTTP `200`；全链路日志 `0` 密钥泄露 |
