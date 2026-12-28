# M7-01 · G01 单轮全链路追踪对账与脱敏验收报告

生成时间：2026-12-26T06:28:14.577Z ｜ 代码基线：`e5c92ceee7f94123f4b328ddf9b7b05fc1a8b5e1` ｜ 隔离环境：`forma-m7-g01-c8ede47105`（原生编译 Go Core + Python Uvicorn + Node BFF + 确定性本机模型桩）

## 1. 分场景按 `request_id` 还原对账

| 场景 | `request_id` | 终态 | 模型调用 | 实际 HTTP 尝试（TCP 连接） | 语义/草案修复 | 首尝试建连 ms | 首尝试 TTFB ms | BFF 首个有效 SSE ms | BFF 总耗时 ms | Go Core RPC 数（累计 ms） |
|---|---|---|---:|---|---:|---:|---:|---:|---:|---|
| model_test | `m7g01-probe-0001` | ok | 1 | 1 (1 新建连接) | 0 | 1.037 | 34.793 | — | 218.545 | 3 (20.481 ms) |
| clarify | `m7g01-clarify-001` | done | 1 | 1 (1 新建连接) | 0 | 0 | 30.174 | 103.599 | 103.819 | 7 (39.991 ms) |
| query | `m7g01-query-0001` | done | 2 | 2 (1 新建连接) | 0 | 0 | 22.255 | 168.382 | 168.611 | 12 (64.139 ms) |
| query_repair | `m7g01-qrepair-01` | done | 3 | 3 (1 新建连接) | 1 | 0 | 31.945 | 261.399 | 261.5 | 13 (67.883 ms) |
| change_repair | `m7g01-crepair-01` | done | 3 | 3 (1 新建连接) | 1 | 0 | 22.147 | 248.124 | 248.282 | 13 (82.257 ms) |
| error_upstream | `m7g01-error-0001` | error | 1 | 1 (1 新建连接) | 0 | 0 | 20.656 | — | 68.803 | 6 (21.579 ms) |
| cancelled | `m7g01-cancel-001` | cancelled | 0 | 0 (0 新建连接) | 0 | — | — | — | 12.408 | 6 (21.194 ms) |

## 2. 脱敏扫描结果

- 扫描范围：Go Core + Python AI Orchestrator + Node BFF 全部标准输出与错误日志。
- 校验项（9 类）：`api_key`, `prompt_sentinel`, `reply_sentinel`, `admin_password`, `core_bff_key`, `core_ai_key`, `core_model_key`, `jwt_bearer`, `jwt_prefix`。
- 泄露计数：**0**（通过）。

## 3. 原始数据与冻结规范

- 冻结测试数据与 5.3 节阈值：[m7-01-frozen-spec.json](./m7-01-frozen-spec.json)
- 完整 G01 三端关联原始记录：[m7-01-g01-report.json](./m7-01-g01-report.json)
- 优化前 Python A 组 3 轮并发基线：[a-20261225/complete.json](./a-20261225/complete.json)（已校验 93,202 请求，`source_verified: true`）
- 优化前单用户浏览器基线：[e2e/README.md](./e2e/README.md)
