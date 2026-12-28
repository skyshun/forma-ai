# M7-08 · Python / BFF 接入 Go 模型网关全栈验收报告（G04–G10）

生成时间：2026-12-27T14:04:56.167Z ｜ 基线：`e5c92ceee7f94123f4b328ddf9b7b05fc1a8b5e1`

- **运行隔离配置**：`AI_MODEL_GATEWAY=go`、`CORE_AI_GATEWAY_KEY` 独立服务身份（Python 未注入 `CORE_AI_KEY`）、`CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`（撤销旧 `ResolveModel`）、`AI_STREAM_TEXT=1`。
- **G06 密钥隔离**：全链路共 8 次外部模型调用均由 Go Core 内部解密认证，旧 `ResolveModel` 调用 **0 次**，三端日志与响应明文 API Key 扫描 **0 泄露**。
- **G07 连接测试**：`POST /api/models/:id/test` 经 Go `ProbeModel` 完成固定探测（严格 **1 次**尝试，`{ ok: true }`）。
- **G05 受控流式与取消**：纯文本澄清首块 `text_delta` 在 **144.5 ms** 到达（总耗时 347.6 ms，共 2 块），首块后取消即时中止 Go `StreamComplete` 与上游 TCP 连接并落入唯一 `cancelled` 终态；同 `Idempotency-Key` 重连 **0** 次额外模型调用。
- **G04 / G08 / G10 业务一致性**：ChatBI 触发 1 次语义修复（Go 自动以 `MODEL_TASK_TYPE_REPAIR` 承接，返回 2 行真实聚合结果，0 条 `text_delta`）；结构变更经 Core 预览生成提案并人工审批通过（0 条 `text_delta`）；M5 超级管理员越权指令 0 模型调用拒绝；普通 CRUD 正常返回 2 条记录。

- 原始数据：[m7-08-e2e-report.json](./m7-08-e2e-report.json)
