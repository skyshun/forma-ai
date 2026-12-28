# M7-10 · G12 发布决策、默认路径与运维复测总览

生成日期：2026-12-26 ｜ [M7 开发进度表](../../../docs/m7-model-gateway.md)

## 1. 最终发布决策

- **决策结论**：**批准 Go 模型网关按分阶段灰度清单推进受控上线**（代码仓库默认保持 `AI_MODEL_GATEWAY=python` 与 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=0` 的安全兼容态，生产按 [生产部署指南 §8](../../../docs/guides/production-deployment.md) 逐阶段切流并最终撤销旧 `ResolveModel`）。
- **核心依据（区分安全架构与性能口径）**：
  1. **硬性条件全部通过**：契约 0 漂移，Go 17/17、Python 243/243、BFF 29/29、Web 44/44 全绿；越权、明文密钥泄露、重复提案与跨会话串写均为 **0**；取消、撤权（G10）与兼容回退/切流撤销（G11）均完成全栈实测。
  2. **性能实测结论（诚实对标 §5.3）**：在 4 vCPU / 2 GiB 同构断网容器（500 ms 固定桩）三轮四档稳态压测中，C 组（`c-20261226`，193,901 请求 0 失败）全面优于已高度优化的 B 组（`b-20261226`，190,622 请求 0 失败）：
     - 50 并发（目标档）：P95 `515.4 ms` vs `531.8 ms`（端到端 `-3.10%`，**平台自身开销降 `-51.6%`**），吞吐 `98.00` vs `96.33 rps`（`+1.73%`），Python+Go 合计 CPU `0.366` vs `0.406 核`（`-9.9%`），稳态新建连接 `0`。
     - 100 并发（压力档）：P95 `524.9 ms` vs `582.8 ms`（端到端 `-9.94%`，**平台自身开销降 `-69.9%`**），吞吐 `191.18` vs `184.33 rps`（`+3.71%`），合计 CPU `0.672` vs `0.736 核`（`-8.7%`）。
     - 因 B 组已距 500 ms 模型桩下限仅 31.8 ms（理论最大端到端降幅 5.98%），**不将 C 组记为“端到端 -15% / +20% 提速达标”**，而是记录为**“零性能代价（实际更低尾延迟与更低总 CPU）下的安全架构与集中治理升级”**。
  3. **安全架构与治理收益**：API Key 永久留在 Go Core（`CORE_AI_GATEWAY_KEY` 隔离 + `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 撤销旧凭据下发）；单实例四维有界并发/FIFO 队列/60s 滑动窗 RPM & TPM/三态熔断/安全退避集中收敛至 Go Core，单用户 50 并发突发时将伴随普通 CRUD P95 从 `43.24 ms`（Python B）压低至 `22.41 ms`（Go C）。

## 2. 原始证据索引（G01–G12）

| 阶段 / 剧本 | 归档证据 | 关键结果 |
|---|---|---|
| M7-01 / G01 | [m7-01-g01-report.md](./m7-01-g01-report.md) · [m7-01-frozen-spec.json](./m7-01-frozen-spec.json) | 7 场景按 `request_id` 完整对账，9 类敏感项 0 泄露 |
| M7-02 / G02-A | [a-20261225/complete.json](./a-20261225/complete.json) | 93,202 请求 0 失败；50c P95 `1040.9 ms` / 100c `1923.0 ms` |
| M7-03 / G03-B | [m7-03-b-report.md](./m7-03-b-report.md) · [b-20261226/complete.json](./b-20261226/complete.json) | 190,622 请求 0 失败；50c P95 `531.8 ms`（-48.91%）/ 100c `582.8 ms`（-69.69%） |
| M7-04 / G04, G05 | [m7-04-report.md](./m7-04-report.md) · [m7-04-report.json](./m7-04-report.json) | 独立双开关默认 `0`；路由快路径省 50% 调用（30/30 一致）；流式首段 -55.5% 且结构化 0 `text_delta` |
| M7-05 / G06 | [m7-05-contract-spec.md](./m7-05-contract-spec.md) | `ModelGatewayService` 三端契约冻结，0 API Key 字段，`ai_gateway` 隔离与旧接口撤销 |
| M7-06 / G03, G07 | `internal/modelgateway/{policy_transport,protocols,runtime,runtime_test}.go` | 共享无 Cookie/禁重定向/抗 DNS 重绑定 Transport、OpenAI/Gemini/Responses 双协议与 `ProbeModel` |
| M7-07 / G08, G09 | `internal/modelgateway/{governor,runtime,governor_test}.go` | 四维并发/队列、RPM/TPM、`UNKNOWN` 用量、安全退避、三态熔断与排空关闭 |
| M7-08 / G04–G10 | [m7-08-e2e-report.md](./m7-08-e2e-report.md) · [m7-08-e2e-report.json](./m7-08-e2e-report.json) | `AI_MODEL_GATEWAY=go` + `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 全栈 8/8 通过，0 `ResolveModel`、0 泄露 |
| M7-09 / G02-C, G10, G11 | [m7-09-abc-decision-report.md](./m7-09-abc-decision-report.md) · [c-20261226/complete.json](./c-20261226/complete.json) · [m7-09-resilience-report.json](./m7-09-resilience-report.json) | 193,901 请求 0 失败，全面优于 B 且零密钥外泄，G10/G11 演练全通过 |

## 3. 默认路径、更新手册与后续复测条件

- **当前仓库默认配置（安全兼容态）**：`AI_MODEL_GATEWAY=python`、`CORE_DISABLE_LEGACY_MODEL_RESOLVE=0`、`AI_ROUTE_FASTPATH=0`、`AI_STREAM_TEXT=0`、`secrets.useAiGatewayKey=false`。
- **已同步更新的部署与操作手册**：
  - 环境与编排：[.env.example](../../../.env.example)、[deploy/docker-compose.yml](../../../deploy/docker-compose.yml)、[deploy/helm/forma/values.yaml](../../../deploy/helm/forma/values.yaml) 及 `configmap`/`core-engine`/`ai-orchestrator`/`bff` 模板（经 `pnpm run check:helm` 校验）。
  - 运维与功能指南：[model-settings.md](../../../docs/guides/model-settings.md)、[copilot.md](../../../docs/guides/copilot.md)、[production-deployment.md](../../../docs/guides/production-deployment.md)。
- **生产全量放行前与 P2 复测条件**：
  1. **30 分钟长稳压测**：**已于 2026-12-26 完成**（[`c-soak-20261226`](./m7-soak-report.md)，50 并发 179,698 请求 0 失败、0 新连接、FD 恒定 127、RSS 稳态 112.7 MiB、P95 漂移 +0.1 ms）。
  2. **分阶段灰度切流与回退全栈演练**：**已于 2026-12-27 完成**（[`m7-canary-drill-report.md`](./m7-canary-drill-report.md)，落地 BFF 隔离账号白名单与 `sha256` 稳定用户分组路由 + Helm `aiOrchestratorCanary` 仅挂 `CORE_AI_GATEWAY_KEY`，四阶段灰度→回退→全量撤销旧接口全绿、0 双发、0 泄露）。
  3. **P2 演进（M7-11 & M7-12）**：**均已于 2026-12-26 完成并归档**（[M7-11 多模型评估](./m7-11-multimodel-report.md)、[M7-12 独立网关与多副本决策](./m7-12-deployment-decision.md)）。
  4. **真实模型低频验收（生产上线前运维自选）**：在受控额度内对获准真实模型执行 `pnpm run eval:routing`（分别记录固定样本与真实模型质量，禁止高并发压测付费接口）。
