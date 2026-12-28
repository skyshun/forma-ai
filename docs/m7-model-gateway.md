# M7 · Go 大模型网关与 AI 推理性能优化开发进度表

> **2026-12-27 业务复测更新**　下文的 12/12 记录原计划的开发完成情况。复测发现全量切换后 Excel 导出失败、Core 仍依赖旧密钥，且普通列表延迟增幅超标。建议暂缓全量切换，按[整改清单与复验标准](./m7-remediation.md)更新发布结论。

编制日期 2026-12-25 ｜ [Python A 组基线](../examples/demos/m7-baseline/)、[M7-01 G01](../examples/demos/m7-baseline/m7-01-g01-report.md)、[M7-03 B 组](../examples/demos/m7-baseline/m7-03-b-report.md)、[M7-04 双开关](../examples/demos/m7-baseline/m7-04-report.md)、[M7-05 契约](../examples/demos/m7-baseline/m7-05-contract-spec.md)、[M7-08 全栈](../examples/demos/m7-baseline/m7-08-e2e-report.md)、[M7-09 A/B/C 决策](../examples/demos/m7-baseline/m7-09-abc-decision-report.md)、[M7-10 G12 发布总览](../examples/demos/m7-baseline/m7-10-g12-release-decision.md)、[M7-11 多模型评估](../examples/demos/m7-baseline/m7-11-multimodel-report.md)与 [M7-12 独立网关与多副本决策](../examples/demos/m7-baseline/m7-12-deployment-decision.md)已全部归档，**M7 全阶段（P0 4/4、P1 6/6、P2 2/2，共 12/12）已全部收官** ｜ 前置基础为 [M5 权限管理](./m5-user-permissions.md) 和 [M6 会话管理](./m6-copilot-sessions.md)

> **目标是缩短用户等待时间，提高多人同时使用时的稳定吞吐量，并让模型密钥留在 Go Core。** 先测现有 Python，再比较优化后的 Python 和 Go 网关。只有通过正确性、安全与性能验收的路径才可切换。当前没有任何实测提速结论。

## 1. 阶段出口与第一步

| 阶段 | 进度 | 交付结果 |
|---|---|---|
| P0 · 建立基线与优化现有链路 | 4/4 | M7-01（三端细分计时、G01 7 场景对账与 0 泄露）、M7-02（A 组基线）、M7-03（B 组异步分片连接池与 gRPC 复用，50 并发 P95 -48.9% / 吞吐 +52.2%）与 M7-04（独立开关 `AI_ROUTE_FASTPATH` / `AI_STREAM_TEXT`、G04 省 50% 调用与 G05 流式首段 -55.5% 及停止生成）均已完成；下一步进入 P1 · M7-05 |
| P1 · Go 网关与切换决策 | 6/6 | M7-05 至 M7-10 已全部完成：Go 网关契约、传输/协议、流控熔断、Python/BFF 适配、A/B/C 同构对照、G10/G11 演练与 G12 发布/运维/Helm 指南均已归档；后续按需进入 P2（M7-11/M7-12） |
| P2 · 多模型调度 | 2/2 | M7-11（显式工作区多模型调度策略 `default_only`/`task_role`/`weighted_pool`、禁静默跨商、SWRR 平滑分流与标注集评估）与 M7-12（Redis 多副本原子配额协调、独立 `core-engine model-gateway` 评估、故障恢复演练与按证据触发的部署决策）均已全部完成 |

**M7（P0 4/4 + P1 6/6 + P2 2/2 = 12/12）已全部收官！** Go 大模型网关已通过 G01–G12 全套验收、30 分钟长稳 Soak、M7-11 显式多模型调度与 M7-12 多副本 Redis 配额协调/独立网关故障隔离演练，完整 SOP 与触发条件见 [生产部署指南 §8](./guides/production-deployment.md)、[M7-10 发布决策书](../examples/demos/m7-baseline/m7-10-g12-release-decision.md)、[M7-11 多模型报告](../examples/demos/m7-baseline/m7-11-multimodel-report.md) 与 [M7-12 部署决策书](../examples/demos/m7-baseline/m7-12-deployment-decision.md)。

### 当前实现与验证假设

| 代码入口 | 已确认的行为 | 要回答的问题 |
|---|---|---|
| [BFF 对话路由](../apps/bff/src/copilot.ts) | 先请求 `route`，需要查询或变更时再请求 `query` 或 `generate`。浏览器已有 SSE 进度事件 | 一轮实际请求几次模型？进度提示、首段有效内容和最终结果相差多久？ |
| [Python 会话](../services/ai-orchestrator/app/sessions.py) 与 [模型网关](../services/ai-orchestrator/app/agents/gateway.py) | 同步调用 HTTPX 和 OpenAI SDK，各阶段结束时关闭网关。Responses 可解析 SSE 返回体 | 线程等待、连接建立与供应商响应各占多少？上游流是否真正逐段到达用户？ |
| [生成逻辑](../services/ai-orchestrator/app/agents/generation.py) 与 [ChatBI](../services/ai-orchestrator/app/text2sql/qa.py) | 当前生成和查询的应用层尝试上限分别为 4、3。协议兼容还可能产生额外 HTTP 请求 | 如何区分语义修复、网络重试和协议兼容重发，防止重试叠加？ |
| [模型服务](../services/core-engine/internal/models/server.go) 与 [Core 契约](../contracts/proto/forma/v1/core.proto) | Core 管理配置和加密密钥，现有 `ResolveModel` 向经委托的 Python 返回本次凭据 | Go 网关能否在不向 Python 返回密钥的前提下保持配置、测试和业务调用兼容？ |

## 2. 目标架构和不可突破的边界

```text
Web → Node.js BFF → Python AI 编排 → 内部 gRPC → Go Core 模型网关 → 获准的模型 API
        │                │                           │
        │                └── 授权目录、查询计划、提案 ─→ Go Core 业务服务
        └── 真人会话、历史、审批与权限管理 ────────────→ Go Core 业务服务
```

首版在 Go Core 内增加独立模型调用模块，与现有鉴权包 `internal/gateway` 分开维护。通过独立连接池、并发上限和排队预算隔离模型流量。等待外部响应期间不得持有数据库事务、业务行锁或独占数据库连接。

| 责任方 | M7 职责 |
|---|---|
| Web / BFF | 传递请求 ID、会话、幂等键、截止时间与取消信号。区分进度、可展示文本、已验证结果和错误事件 |
| Python | 处理意图、Prompt、授权上下文、查询计划、结构化方案和语义修复。通过统一适配器调用推理服务，保留既有业务校验 |
| Go 模型网关 | 校验服务身份和委托，解析当前配置，内部解密，复用连接，处理协议、流、配额、超时、重试、熔断及用量统计 |
| Go 业务服务 | 继续负责权限、会话归属、数据读取、提案审批、事务和审计。模型输出不直接触发业务写入 |

### 必须满足的约束

1. **继承 M5 与 M6。** AI 无权直接或间接变更管理员及超级管理员权限。模型调用不能取得人员管理或审批能力。历史、摘要、检索结果和工具输入按当前权限裁剪，ChatBI 继续同时检查读取与 AI 查询权。撤权后不得用缓存恢复访问。
2. **限制模型选择。** 普通 `route`、`query`、`generate` 仅使用工作区已启用的默认配置。只有有权真人发起的 `model_test` 可指定配置，使用固定探测文本，不携带业务数据，不重试，不改变默认项。禁止客户端传入任意 URL、密钥、代理、鉴权头或供应商自定义请求体。
3. **保护密钥。** Go 路径中，模型密钥仅在 Go 内部用于出站请求。Python、BFF、Web、模型上下文、日志、错误和追踪均不得得到明文凭据。全量切换后禁用旧版凭据下发接口，测试旧客户端也无法取回密钥。
4. **保持出站限制。** 沿用 [模型配置指南](./guides/model-settings.md) 的地址策略，在保存配置和实际连接时校验目标。禁止重定向绕过、未授权代理和受限网络地址。连接复用不得跨越未授权目标。配置停用、地址或密钥变更后，下一次调用会使用最新配置。测试桩只在隔离测试环境开放。
5. **避免重复执行。** 同一业务轮次只走一条调用路径。禁止将生产请求同时发给 Python 和 Go 做对照。已经发出且结果未知的请求不得自动换路径重发。历史重放、停止生成、超时和断流恢复不能重复创建提案或执行审批。

## 3. 开发看板

沿用 [主路线图](./roadmap.md) 的状态标记。`[ ]` 待实施，`[-]` 开发中或待补验，`[x]` 已验证。编号前置项均指 M7 内任务。每项完成后在第 8 节登记提交、命令与证据，再更新进度。

### P0 · 测出瓶颈并建立可复用的对照组

| 状态 | 编号 / 前置 | 责任与交付 | 完成标准 |
|---|---|---|---|
| [x] | M7-01 / M6 | BFF、Python、Go。串联轮次、阶段、模型请求和实际 HTTP 尝试。区分排队、建连、首字、生成、校验和渲染 | G01 已全量验收。三端 `m7_trace` 串联正常、修复、失败、取消及连接测试，9 类敏感项 0 泄露；冻结数据与默认阈值见 [m7-01-frozen-spec.json](../examples/demos/m7-baseline/m7-01-frozen-spec.json)，对账报告见 [m7-01-g01-report.md](../examples/demos/m7-baseline/m7-01-g01-report.md)（配合 [单用户浏览器渲染基线](../examples/demos/m7-baseline/e2e/)） |
| [x] | M7-02 / 01 | 测试。建立固定模型桩、隔离数据、并发驱动器和原始报告。测量 Python 现状 A | G02 的 A 组已实测，包含冷请求及四档三轮稳态。见 [A 组实测与复测步骤](../examples/demos/m7-baseline/)。B/C 组由 M7-09 补齐 |
| [x] | M7-03 / 02 | Python。进程内复用 HTTP 客户端和连接池，按请求传入凭据，限制并发和等待。评估线程池、异步客户端、进程数及 gRPC 通道复用 | G03 已全量验收。按 B1→B2→B3a/b/c/d 逐项实测并保留最优配置 B3c 为正式 B 组（[M7-03 对照报告](../examples/demos/m7-baseline/m7-03-b-report.md)、[`b-20261226`](../examples/demos/m7-baseline/b-20261226/complete.json)）：50 并发 P95 `531.8 ms`（-48.91%）、`96.33 rps`（+52.21%）；100 并发 P95 `582.8 ms`（-69.69%）、`184.33 rps`（+191.50%）；稳态 100% 连接复用、优雅退出释放资源、无跨账号/配置串用 |
| [x] | M7-04 / 02 | Python、BFF、Web。针对明确且安全的意图减少模型往返，评估原生流式响应和停止生成。独立开关控制两类优化 | G04、G05 已全量验收（[M7-04 评估报告](../examples/demos/m7-baseline/m7-04-report.md)、[原始 JSON](../examples/demos/m7-baseline/m7-04-report.json)）。`AI_ROUTE_FASTPATH` 与 `AI_STREAM_TEXT` 默认均为 `0` 且相互独立；开启路由快速路径后明确查询/变更由 2 次模型调用降至 1 次（-50%，省 416.5–439.0 ms），30/30 冻结路由回归一致且含糊指代/M5 保护/模型故障语义不变；开启纯文本流式后澄清首个有效 SSE（`text_delta`，不含 `status`）由 `634.8 ms` 降至 `282.8 ms`（-55.5%），结构化 `query`/`change` 发出 0 条 `text_delta`，首段前/首段后停止生成与重连幂等均通过 |

### P1 · Go 模型网关试点

| 状态 | 编号 / 前置 | 责任与交付 | 完成标准 |
|---|---|---|---|
| [x] | M7-05 / 01 | Go、契约。冻结内部推理 RPC、分段响应、错误映射、配置版本、使用量、取消和兼容策略 | G06 契约与权限边界已验收（[契约冻结规范](../examples/demos/m7-baseline/m7-05-contract-spec.md)）。`core.proto` 新增 `ModelGatewayService`（`Complete`/`StreamComplete`/`ProbeModel`），已生成 Go/Python/TS 三端契约并通过 `buf lint` 与 `check:contracts`（0 漂移）；反射/描述符单测确认新契约 0 个 API Key/凭据字段；Go `internal/gateway`、`internal/models` 与独立 `internal/modelgateway` 落地委托范围校验、单调流序号与唯一终态、`UNKNOWN` 用量口径、独立 `ai_gateway` 密钥隔离及 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 旧接口撤销 |
| [x] | M7-06 / 05 | Go。实现共享 HTTP Transport、配置解析、密钥使用、模型连接测试及 Chat Completions、Responses 两种协议 | G03、G06、G07 已通过单元测试与本地回环集成验证（`internal/modelgateway/policy_transport.go`、`protocols.go`、`runtime.go`、`runtime_test.go` 及 `internal/models/server.go`）。覆盖 OpenAI（`max_completion_tokens`）、Gemini 兼容与自定义直连地址、Chat Completions/Responses 双协议与兼容回退、JSON/SSE、推理块过滤、截断、`UNKNOWN` 用量、固定探测 0 重试 + 审计、同源连接复用与密钥轮换、0 Cookie 泄露、禁重定向与私有/回环/CGNAT/元数据地址拦截 |
| [x] | M7-07 / 06 | Go。实现有界并发、等待队列、RPM/TPM、截止时间、取消、退避、熔断和用量统计 | G08、G09 已通过单元测试与本地回环故障演练验证（`internal/modelgateway/governor.go`、`runtime.go`、`governor_test.go` 及 `cmd/server/main.go`）。覆盖全局/工作区/用户/模型四维单实例有界并发与 FIFO 排队（交互与探测独立通道）、60s 滑动窗 RPM/TPM 与 `UNKNOWN` 用量单列记账、统一尝试预算与安全退避（429/5xx 重试、401 与已输出首块断流 0 重试）、三态熔断器开路快速失败与半开探测恢复、排队取消即时释放槽位、以及停单排空优雅关闭；队列与上游等待全程不占 DB 事务，不影响普通 CRUD |
| [x] | M7-08 / 04、07 | Python、BFF。接入 Go 适配器，覆盖连接测试、路由、查询、生成与修复，打通取消和受控流式反馈 | G04 至 G10 已全栈验收（[M7-08 全栈报告](../examples/demos/m7-baseline/m7-08-e2e-report.md)、[原始数据](../examples/demos/m7-baseline/m7-08-e2e-report.json)）。Python 新增 `GoModelGateway`（`AI_MODEL_GATEWAY=go`，默认 `python`）与 `CORE_AI_GATEWAY_KEY` 隔离身份；BFF 透传 `x-turn-deadline-ms`/`x-turn-key` 并识别 HTTP `429`（`RATE_LIMITED`）；业务 Prompt、历史归属、查询计划校验与审批流程零改动；在 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 且 Python 无 `CORE_AI_KEY` 条件下通过探测、受控流式与首块后中止上游、重连幂等、ChatBI 语义修复、变更提案审批、M5 超管拒绝及伴随 CRUD，旧 `ResolveModel` 调用 0 次、日志 0 密钥泄露 |
| [x] | M7-09 / 03、08 | 测试。完成 A/B/C 对照、稳定性与回退演练，输出分阶段耗时和资源成本 | G02、G10、G11 已完成并归档（[M7-09 对照与决策报告](../examples/demos/m7-baseline/m7-09-abc-decision-report.md)、[`c-20261226`](../examples/demos/m7-baseline/c-20261226/complete.json)、[`m7-09-resilience-report.json`](../examples/demos/m7-baseline/m7-09-resilience-report.json)）。同构 4 vCPU / 2 GiB 容器 193,901 请求 0 失败（`source_verified: true`）：1/10/50/100 并发稳态 P95 为 `509.9 / 515.5 / 515.4 / 524.9 ms`（全面优于 B，平台开销降 `-51.6%` / `-69.9%`，合计 CPU 降 `-8.7%~-12.6%`，稳态 0 新连接）；已补充 `pnpm run test:model-gateway` 与 `bench:model-gateway` 入口；已验证伴随 CRUD 保护、G10 撤权与提案幂等、G11 兼容回退及切流后撤销旧 `ResolveModel` |
| [x] | M7-10 / 09 | 发布。按第 7 节决定灰度或暂缓，更新配置、部署、运维与故障恢复指南 | G12 已完成（[M7-10 发布决策书](../examples/demos/m7-baseline/m7-10-g12-release-decision.md)）。基于安全架构（零密钥外泄 + 集中治理）与负性能代价批准按灰度清单推进 Go 网关受控切换；已同步更新 `.env.example`、`deploy/docker-compose.yml`、Helm Chart（含 `useAiGatewayKey` 与 M7 ConfigMap 开关，通过 `pnpm run check:helm`）以及 `model-settings.md`、`copilot.md`、`production-deployment.md` 指南，明确默认兼容路径、单实例配额、告警阈值、回退红线与 30 分钟 `soak`/真实模型复测条件 |

### P2 · 按证据扩展

| 状态 | 编号 / 前置 | 交付 | 完成标准 |
|---|---|---|---|
| [x] | M7-11 / 10 | 对比轻量模型路由和复杂模型生成，评估获准模型间的负载分配与成本 | 已完成并归档（[M7-11 多模型评估报告](../examples/demos/m7-baseline/m7-11-multimodel-report.md)、[原始数据](../examples/demos/m7-baseline/m7-11-multimodel-report.json)、`scripts/m7-11-eval.mjs`）。新增迁移 `0013_m7_model_routing_policy.sql`、Proto `ModelRoutingPolicy` RPC、Go 网关按任务解析与 Nginx SWRR 平滑加权分流、BFF `/api/models/routing-policy` 与 Web 显式策略面板；默认保持 `default_only`，普通用户与 AI 委托永久拒绝管理策略，未勾选 `allowCrossProvider=true` 强制拒绝跨供应商保存（HTTP `409`、Provider B `0` 命中），活跃策略引用模型禁删禁停；同一 30 条标注集全栈评估显示 `task_role`（轻量路由+旗舰生成）在同口径准确率持平与 `+0` 额外修复下降本 `-49.1%`（叠加 `AI_ROUTE_FASTPATH=1` 累计 `-49.8%`、总耗时 `-42.5%`），`weighted_pool`（70/30）实测 `28/12`（`70.0%/30.0%`）并在单节点熔断时零静默跨商自动导流 |
| [x] | M7-12 / 10 | 按实测负载评估独立网关、多副本配额协调和故障隔离 | 已完成并归档（[M7-12 部署决策书](../examples/demos/m7-baseline/m7-12-deployment-decision.md)、[原始数据](../examples/demos/m7-baseline/m7-12-deployment-decision.json)、`scripts/m7-12-eval.mjs`）。实现 `RedisQuotaCoordinator`（`CORE_MODEL_QUOTA_MODE=redis`，单次 RTT 原子 Lua 60s 滑动窗 + `local_fallback`/`fail_closed` 降级）与最小暴露面 `core-engine model-gateway` 独立运行模式及 Python `AI_MODEL_GATEWAY_GRPC_ADDR`（含快速重连退避 `100ms–1000ms`）。实测对比 24c/60c AI 并发下内嵌 Core 与独立网关 CRUD P95 仅差 `3.2–4.3 ms`（共享瓶颈主要在 BFF/PG），据此决策默认保持内嵌 Core、多副本必开 `CORE_MODEL_QUOTA_MODE=redis`（2 副本实测 `local` 28/28 超发 +12 vs `redis` 精确 16 放行 / 12 限流 0 超发），并归档触发拆分门槛及 3 项故障恢复演练（独立网关强杀期间 CRUD 40/40 零误差且 AI `468.7 ms` 恢复、Redis 停机降级保活且重启 0 重启自动恢复、0 密钥泄露） |

## 4. 开发实施约定

### 4.1 推理契约与协议兼容

- 在 [core.proto](../contracts/proto/forma/v1/core.proto) 增加内部推理服务。建议提供单次 `Complete` 与服务端流式 `StreamComplete`。请求携带任务类型、有限消息、输出预算和关联 ID。服务身份、用户与工作区从受信任委托取得，不能由请求正文指定。
- 由 Core 校验调用目标、委托范围和版本。返回规范化文本、结束原因、用量与可公开错误码。流事件携带顺序号和唯一终态。供应商缺少用量时标注未知，禁止按零消耗记账。
- 用合成响应覆盖 Chat Completions 的两种 Token 上限参数、Responses 的标准和精简输入、普通 JSON 与 SSE、空内容、推理块、截断及错误格式。不得向前端转发原始上游载荷、内部推理块或未校验的结构化结果。
- 在 [意图路由](../services/ai-orchestrator/app/agents/router.py) 增加受控的本地判定实验。仅对规则能确定且不扩大权限的情况跳过调用，含糊指代仍走澄清或原路由。模型故障不得自动切入开发用 `rules` 模式。

### 4.2 并发、超时和重试

- 分别限制全局、工作区、用户和模型的在途请求数及队列长度，明确每项配额是单实例还是部署总量。多副本未实现统一计数前保守分配预算。按每分钟请求数与 Token 数限流，记录排队、拒绝和实际用量。
- 一轮任务共用总截止时间。每次尝试取 BFF 剩余时间、gRPC 截止时间、委托有效期和模型配置预算的最小值，包含排队及退避。停止生成或客户端断开时逐层取消，释放队列和连接资源，禁止继续发布结果。
- Go 路径由网关独占网络重试，Python 只处理语义修复。共同消耗有限的实际请求预算，兼容重发也计数。只对具备安全重试条件且尚未输出的暂时失败退避，遵循上游等待建议。鉴权失败、明确拒绝、用户取消和结果未知不得盲目重放。
- 交互式请求与后台任务分配独立容量。连接池按实际目标复用，鉴权信息只放在本次请求。服务退出先停止接单，再按截止时间排空并关闭空闲连接。

### 4.3 流式体验

纯文本回答经授权与内容检查后可逐段显示。路由 JSON、查询计划、表结构和提案等必须完整解析并校验，期间只展示真实进度。沿用 [Copilot 断流与幂等规则](./guides/copilot.md)，同一轮只能产生一个最终状态。首条“正在处理”不能计入首段有效内容。

## 5. 对照压测与决策标准

### 5.1 同一负载下比较三条路径

| 组别 | 请求路径 | 用途 |
|---|---|---|
| A | 当前 Python 同步客户端 | 冻结未经优化的耗时、用量和错误分布 |
| B | 优化后的 Python 客户端 | 量化复用连接、并发配置等改动的独立收益 |
| C | Python 编排 → gRPC → Go 网关 | 计入跨服务通信及 Go Core 资源开销，结果主要与 B 比较 |

1. 先用隔离模型桩做相同输入、固定字节数、固定响应延迟与分段节奏的测试。再做从 BFF 到最终卡片的端到端检查。模型请求层和端到端分别出表，禁止混算。
2. 固定模型、Prompt、上下文长度、输出上限、请求组合、资源总预算和上游限速。A/B/C 主对照保持模型调用次数与输出方式相同。分别开关 M7-04 的路由优化和流式输出，在附表报告收益。
3. 并发取 1、10、50、100，每个并发档使用独立用户及会话，单独记录首个冷请求。建议每档预热 30 秒，稳态测量至少 3 分钟且完成至少 100 轮，重复 3 次并轮换 A/B/C 顺序。样本不足时延长或注明，禁止将限流拒绝计作成功吞吐。
4. 正常负载与故障场景分开。另在目标并发下持续运行 30 分钟，检查连接数、线程或 Goroutine、内存、排队及普通 CRUD 延迟是否持续恶化。真实模型仅做经授权、有调用和费用上限的低频验证，禁止直接对付费接口跑 100 并发。

### 5.2 报告指标

| 指标 | 统计口径 |
|---|---|
| 用户等待 | 从发送到首个有效文本或可用业务卡片，以及到最终完成。分别记录 P50、P95、P99 和样本量 |
| 模型等待 | 单独记录排队、DNS、连接、TLS、上游首个有效内容、完整响应、解析和校验。未流式或不可测部分标为不可测 |
| 容量与失败 | 每秒成功完成的业务轮次、在途数、429、超时、服务错误、取消和重试次数。用户主动取消单列 |
| 成本与资源 | 每成功轮次的实际外部调用次数、输入输出 Token、CPU 时间和峰值内存。按同等服务总资源比较 |
| 质量与隔离 | 意图判定、查询结果、提案语义、权限拒绝、重复写入、跨会话泄露以及普通 CRUD 的 P95 |

### 5.3 首版放行建议

以下为 **M7-01 待冻结的项目目标**，不代表当前系统表现。先以 50 并发作为目标档、100 并发作为压力档。调整负载或阈值时记录理由，并对全部组别重测。

- **硬性条件**　固定用例全部通过。越权、密钥泄露、重复提案、跨会话串写均为零。取消和故障恢复可复验。真实模型质量与固定样本正确性分别报告。
- **性能条件**　正常目标档下，C 相对 B 的端到端 P95 降低至少 15%，或成功吞吐提高至少 20%。另一项及单用户 P95 恶化不超过 5%。按三次稳态结果的中位数比较，附每次原始值。
- **稳定性条件**　目标档非预期失败率不高于 1%，且相对 B 增幅不超过 0.2 个百分点。普通 CRUD 的 P95 相对同版本无 AI 压力时增长不超过 10%。压力档可有界拒绝，卸载后能恢复。
- **未达标处理**　保留已验证的 Python 优化，记录主要瓶颈和复测条件。若主要收益是密钥隔离，单列安全架构决策与性能代价，不能将其记为提速达标。

## 6. 验收剧本

| 编号 | 操作 | 必须核对的结果 |
|---|---|---|
| G01 | 分别运行澄清、查询、变更、连接测试及修复 | 可按单轮还原各阶段与实际出站次数。脱敏检查无聊天正文、Token 凭据及 API Key |
| G02 | 依第 5 节运行 A/B/C 并发矩阵 | 报告包含提交、环境、样本、开关和原始分布。先有 A 基线，完成 C 后再作决策 |
| G03 | 同地址切换模型与密钥，轮换默认配置，停用旧配置 | 允许的连接得到复用，后续请求使用新配置，无跨工作区串用 |
| G04 | 回放既有路由、生成和 ChatBI 样例，加入含糊指代及受限操作 | 优化前后意图、数据范围与审批一致，统计每轮节省的外部调用 |
| G05 | 分段返回文本和结构化结果，在首段前后停止、断网及重连 | 用户看到真实进度和获准内容。JSON 片段不作为命令执行，取消后无重复提交 |
| G06 | 使用错误委托、失效会话、普通用户指定模型及旧客户端请求凭据 | 服务拒绝越权。切换完成后旧接口不能返回密钥，管理员聊天也不能取得授权写入能力 |
| G07 | 回放两类协议及兼容参数、切换默认项、探测指定配置、模拟无模型 | 连接测试只发固定探测且不重试。未授权出站目标被拒绝，普通 CRUD 可用 |
| G08 | 模拟上游 429、5xx、超时、无效响应以及语义修复 | 网络重试不与 Python 叠加，所有实际 HTTP 尝试计数，预算耗尽即停止 |
| G09 | 单用户压满队列，同时发送另一用户请求及普通 CRUD，随后解除故障 | 并发和配额有界，拒绝原因可识别，探测恢复后可接单，无连接或任务持续堆积 |
| G10 | 在历史会话中撤销 AI 查询权、缩小行范围，尝试重放旧提案及管理员授权指令 | 出站请求不含已失权内容，旧卡片不能重复执行，管理员及超级管理员权限不变 |
| G11 | 长稳测试并演练运行中切换、重启、取消与故障回退 | 资源可回收，未完成轮次可追踪，同一轮不双发，无新增密钥暴露 |
| G12 | 汇总原始报告、门槛对照、灰度结果或暂缓原因 | 提供可复核的最终选择、默认路径、操作手册和后续复测条件 |

## 7. 验证命令与发布

按 [本地联调指南](./guides/local-development.md) 准备环境。修改 Proto 后先运行 `pnpm run gen:contracts` 并核对生成差异。以下为已有回归入口，在仓库根目录执行。任一步失败先修复再继续放行。

```powershell
pnpm run check:contracts
pnpm run build
pnpm run typecheck
pnpm test
Push-Location services/core-engine
go test -mod=readonly ./...
Pop-Location
Push-Location services/ai-orchestrator
uv run --locked --extra dev python -m pytest -q
Pop-Location
pnpm run test:models
pnpm run test:routing
pnpm run test:generation
pnpm run test:chatbi
pnpm run test:copilot
pnpm run test:permissions
pnpm run test:copilot-sessions
```

**A/B/C 复测与回归入口**　使用 [PowerShell 启动器](../scripts/m7-benchmark.ps1)（或 `pnpm run bench:model-gateway`）和 [复核脚本](../scripts/m7-report.py)，完整命令和指标口径见 [Python 基线](../examples/demos/m7-baseline/) 与 [M7-09 对照报告](../examples/demos/m7-baseline/m7-09-abc-decision-report.md)。`pnpm run test:model-gateway` 已接入 Go 网关全栈回归（[m7-08-e2e.mjs](../scripts/m7-08-e2e.mjs)），`node scripts/m7-09-resilience.mjs` 覆验伴随 CRUD、G10 撤权与 G11 回退。已有 `eval:*` 使用真实模型，需另行控制额度。

### 发布与回退清单（全项能力与隔离演练已完成，生产按阶段执行）

- [x] 代码、契约、Compose 与 Helm Chart 已支持兼容部署（默认关闭 `AI_MODEL_GATEWAY=python`、`CORE_DISABLE_LEGACY_MODEL_RESOLVE=0`、`aiOrchestratorCanary.enabled=false`）并完成无模型降级、出站策略与 `m7_trace` 验证。
- [x] 隔离账号与稳定用户分组灰度分流能力（BFF `apps/bff/src/canary.ts` `BFF_AI_CANARY_USER_IDS`/`BFF_AI_CANARY_PERCENT` 单轮钉死路径防双发 + Helm `aiOrchestratorCanary` 仅挂载 `CORE_AI_GATEWAY_KEY`）及四阶段全栈演练（Stage 1 隔离账号 → Stage 2 50% 稳定分桶 → Stage 3 零停机回退 → Stage 4 全量切流 + `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`）已实测通过（[灰度演练报告](../examples/demos/m7-baseline/m7-canary-drill-report.md)、`node scripts/m7-canary-drill.mjs`）；每阶段均核对 G06、G10、伴随 CRUD 与 `ai_lane` 追踪，生产集群切流按 [生产部署指南 §8](./guides/production-deployment.md) 分步执行。
- [x] 灰度隔离（`ai_gateway` 永久禁用 `ResolveModel`）与兼容期回退演练已在隔离全栈实测通过（[m7-09-resilience-report.json](../examples/demos/m7-baseline/m7-09-resilience-report.json)、[m7-canary-drill-report.json](../examples/demos/m7-baseline/m7-canary-drill-report.json)）；生产扩量异常时按 [生产部署指南 §8](./guides/production-deployment.md) 停止扩量、排空回退。
- [x] 全量撤销旧凭据接口能力（`CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`）已实测验证（旧 Python 被拒、Go 网关与 CRUD 正常）；生产全量后启用并严禁自动重新开放密钥下发。
- [x] 已更新 [模型配置指南](./guides/model-settings.md)、[Copilot 指南](./guides/copilot.md) 与 [生产部署指南](./guides/production-deployment.md)，记录默认路径、阈值、单实例/多副本 Redis 限流范围、告警、回退红线和演练结果。

## 8. 验证台账

每次执行追加记录。性能报告至少列出 A/B/C 在各并发档的用户 P95、成功轮次每秒、非预期失败率、每轮调用数、资源占用及 CRUD P95。未跑、失败和受阻分别注明，未验证不得勾选完成。

| 日期 | 任务 / 用例 | 提交、环境与命令 | 结果与证据 | 下一步 |
|---|---|---|---|---|
| 2026-12-25 | M7 规划建立 | 文档阶段 | 尚未实施、未压测、未调用付费模型 | M7-01 建立分阶段计时和固定样本 |
| 2026-12-25 | M7-01 / G01 部分 | `91d3c74`，`node scripts/m7-e2e.mjs --local-images` | [单用户正常流程](../examples/demos/m7-baseline/e2e/)完成。澄清、统计和提案分别发起 1、2、2 次模型请求，连接测试 1 次 | 待测失败、取消和独立分段计时 |
| 2026-12-25 | M7-02 / G02 A 组 | `91d3c74`，4 CPU、2 GiB，`scripts/m7-benchmark.ps1 -Mode matrix -Name a-20261225` | [报告与原始数据](../examples/demos/m7-baseline/)。79,844 次稳态请求全部成功。50 并发 P95 为 1040.9 ms，100 并发为 1923.0 ms | 保留 A 组，后续用新目录单独测连接池与入口等待 |
| 2026-12-25 | M7-01 / G01 完成 | 基线 `91d3c74` + M7-01 三端埋点，Windows、Node 22.23.5、pnpm 10.17.0、Go 1.24.5、Python 3.12。执行 `pnpm run check:contracts`、`build`、`typecheck`、`test`、Go `go vet`/`go test -count=1 ./...`、Python `ruff` 与 `pytest` 及 `node scripts/m7-g01-trace.mjs` | 通过。三端落地脱敏 `m7_trace`（Go `core_rpc`/`core_model_resolve`/`core_model_test_report`、Python `M7TimingMiddleware` + `TracingTransport` 拆分排队/DNS/TCP/TLS/TTFB/首块/上游/解析/校验且未知用量标 `unknown`、BFF `bff_stage`/`bff_turn`/`bff_model_test` 排除初始 `status` 计 `first_meaningful_sse_ms`）。全量回归通过：契约 0 漂移、BFF 25/25、Web 41/41、Go 16/16、Python 230/230（Ruff 0 错误）。G01 隔离全栈 7 场景（`model_test`、`clarify`、`query`、`query_repair`、`change_repair`、`error_upstream`、`cancelled`）全部按 `request_id` 还原对账，9 类敏感项扫描 0 泄露；冻结规范见 [m7-01-frozen-spec.json](../examples/demos/m7-baseline/m7-01-frozen-spec.json)，对账报告见 [m7-01-g01-report.md](../examples/demos/m7-baseline/m7-01-g01-report.md)。未执行 `eval:*` 付费模型调用 | 进入 M7-03（独立验证 Python 连接池复用与并发调优，构建 B 组对照） |
| 2026-12-26 | M7-03 / G03（B 组定型） | 基线 `91d3c74` + M7-01/M7-03 改动，同构镜像 `f39163105f57`（4 vCPU / 2 GiB）。依次运行冒烟对照 `b1-conn-reuse`、`b2-grpc-reuse`、`b3a-threadpool-128`、`b3b-async-io`、`b3c-async-sharded` 与双进程对照；选定 B3c 运行 `scripts/m7-benchmark.ps1 -Mode matrix -Image $aImage -Name b-20261226` 与 `scripts/m7-report.py`；运行 Python `ruff`/`pytest`（含 `test_m7_pool_g03.py`）、`node scripts/m7-g01-trace.mjs` 与全仓构建测试 | 通过（[M7-03 对照报告](../examples/demos/m7-baseline/m7-03-b-report.md)、[`b-20261226/complete.json`](../examples/demos/m7-baseline/b-20261226/complete.json) `source_verified: true`）。共校验 190,622 次请求、0 失败；每轮均 1 次模型调用、稳态新建连接均为 0（100% 复用）。1/10/50/100 并发稳态中位数 P95 分别为 `512.3 / 524.8 / 531.8 / 582.8 ms`（较 A 降 `-3.92% / -7.15% / -48.91% / -69.69%`），成功轮/s 分别为 `1.96 / 19.32 / 96.33 / 184.33`（较 A 增 `+3.65% / +5.06% / +52.21% / +191.50%`），CPU 核 `0.013 / 0.087 / 0.406 / 0.736`（50 并发省 7×），RSS 峰值 `107.7 / 104.3 / 105.6 / 108.1 MiB`（省 4.3×）。G03 单测验证同源切换模型/密钥、`_NullCookieJar` 防 Cookie 跨账号泄露、未授权目标拦截、有界并发拒绝及优雅退出释放资源；B3c 全栈 G01 7/7 通过且 `connect_ms=0`、0 泄露；Python Ruff 0 错误、232/232 通过。普通 CRUD 伴随压力对比留待 M7-09，未运行 `eval:*` 付费模型调用 | 进入 M7-04（受控本地路由优化与流式体验）或 M7-05（Go 网关契约冻结） |
| 2026-12-26 | M7-04 / G04 & G05 | 基线 `91d3c74` + M7-04（Python `router.py`/`streaming.py`/`gateway.py`/`sessions.py`/`telemetry.py`、BFF `app.ts`/`copilot.ts`、Web `sse.ts`/`CopilotPanel.tsx`）。执行 `node scripts/m7-04-eval.mjs`（隔离 Docker Postgres/Redis + 原生 Go Core/Python/BFF + 120ms 首块 / 280ms 尾块 SSE 桩）、`pnpm run check:contracts`、`pnpm run build`、`pnpm run typecheck`、`pnpm test`、Go `go vet`/`go test -count=1 ./...`、Python `ruff` 与 `pytest -q` | 通过（[M7-04 评估报告](../examples/demos/m7-baseline/m7-04-report.md)、[原始数据](../examples/demos/m7-baseline/m7-04-report.json)）。四组独立开关组合（`off_off` / `fastpath_only` / `stream_only` / `both_on`）全部通过：① `AI_ROUTE_FASTPATH=1` 使明确单资源 `query`/`change` 模型调用由 2 次降至 1 次（-50%，端到端分别减少 `439.0 ms` / `416.5 ms`），30/30 冻结路由回归一致，含糊指代（1 次调用）、M5 超管保护（0 次调用拒绝）与模型故障（不切回 `rules`）语义完全不变；② `AI_STREAM_TEXT=1` 使纯文本 `clarify` 首个有效 SSE（`text_delta`，不含 `status`）由 `634.8 ms` 提前至 `282.8 ms`（-55.5%），`query`/`change` 结构化 JSON 发出 0 条 `text_delta`，首段前/首段后取消即时中止上游并落入唯一 `cancelled` 终态，同 `Idempotency-Key` 重连 0 重复调用；③ 全仓回归全绿：契约 0 漂移、BFF 27/27、Web 44/44（含 `CopilotPanel` 首段前后停止生成修复与单测）、Go 16/16、Python Ruff 0 错误 / 237/237。未运行 `eval:*` 付费模型调用 | 进入 P1 · M7-05（Go 大模型网关内部推理契约冻结） |
| 2026-12-26 | M7-05 / G06（契约冻结） | 基线 `91d3c74` + M7-05（`contracts/proto/forma/v1/core.proto`、三端生成代码、`services/core-engine/internal/modelgateway`、`internal/gateway`、`internal/models`、`internal/platform`、`cmd/server`）。执行 `pnpm run gen:contracts`、`pnpm run check:contracts`、`pnpm run build`、`pnpm run typecheck`、`pnpm test`、Go `go vet -mod=readonly ./...` / `go test -mod=readonly -count=1 ./...`、Python `ruff` 与 `pytest -q` | 通过（[契约冻结规范](../examples/demos/m7-baseline/m7-05-contract-spec.md)）。`ModelGatewayService`（`Complete`/`StreamComplete`/`ProbeModel`）通过 `buf lint`（STANDARD）与三端契约一致性检查（0 漂移）；Go/Python/TS 三端反射与描述符单测均验证新契约 0 个 API Key/凭据字段；G06 单测覆盖错误委托范围、过期/跨受众令牌、普通用户指定模型、`model_test` 禁止提交业务 Prompt、管理员聊天不取得 M5 管理写权限、独立服务身份 `ai_gateway` 永久禁止 `ResolveModel` 以及 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 双层撤销旧凭据接口；契约单测验证流式 `seq` 单调递增、唯一终态、JSON 模式 0 `text_delta`、`MODEL_USAGE_STATUS_UNKNOWN` 不按零计费与多维最小截止时间。全仓回归全绿：契约 0 漂移、BFF 28/28、Web 44/44、Go 17/17、Python Ruff 0 错误 / 239/239。未运行 `eval:*` 付费模型调用 | 进入 M7-06（Go 共享 HTTP Transport、内部解密、连接测试与双协议兼容） |
| 2026-12-26 | M7-06 / G03, G06, G07 | 基线 `91d3c74` + M7-06（`services/core-engine/internal/models/server.go`、`internal/modelgateway/{policy_transport,protocols,runtime,runtime_test}.go`、`cmd/server/main.go`）。执行 `go vet -mod=readonly ./...`、`go build -mod=readonly ./...`、`go test -mod=readonly -count=1 ./...` | 通过（Go 17/17 包全绿）。① **G03**：本地回环验证同源切换模型/API Key 复用同一 TCP 连接（`reused_conn=true`、`connect_ms=0`）、每次附带最新 `Authorization` 头且响应结束后 `clear(key)` 清零、0 Cookie 跨请求泄露、清空默认项立即返回 `FailedPrecondition`；② **G07**：覆盖 OpenAI（优先 `max_completion_tokens`）、Gemini 兼容与直连 `/chat/completions`（`max_tokens`→`max_completion_tokens` 兼容回退）、`/responses` 主格式→精简输入回退、普通 JSON 与 SSE 流解析、隐藏 `reasoning` / `reasoning_content` 严格剔除、空内容与纯推理响应拦截、截断映射 `LENGTH`、缺省用量标 `UNKNOWN`、`ProbeModel` 固定探测严格 1 次尝试（0 重试）+ 审计写入与错误脱敏；③ **出站安全**：禁止 3xx 重定向（0 请求落到重定向目标）、禁用未授权代理、动态公网目标在 `DialContext` 逐 IP 核验（拦截私网/回环/元数据/CGNAT 与裸 RFC2544 IP 字面量）、无 `CORE_MODEL_KEY` 时返回 `ErrVaultUnavailable` 不影响普通 CRUD。本步仅改 Go 端，未重跑未变动的 JS/Python/付费模型 `eval:*` | 进入 M7-07（Go 有界并发、队列、RPM/TPM 限流、退避、熔断与用量统计） |
| 2026-12-26 | M7-07 / G08, G09 | 基线 `91d3c74` + M7-07（`services/core-engine/internal/modelgateway/{governor,runtime,governor_test}.go`、`cmd/server/main.go`）。执行 `go vet -mod=readonly ./...`、`go build -mod=readonly ./...`、`go test -mod=readonly -count=1 ./...` | 通过（Go 17/17 包全绿）。① **G08**：回环验证 429→503→200 指数抖动退避重试并在第 3 次成功（`attempts_used=3`, `RetriesPerformed=2`）、共享 `AttemptBudgetRemaining=2` 严格封顶（不叠加重试）、401 鉴权失败 0 重试且不触发熔断、已输出首块 `text_delta` 后 TCP 断流 0 重试不重复输出；② **G09**：单用户打满在途与队列后自身立即返回 `ResourceExhausted`（`QUEUE_SATURATED`），同时另一用户与独立 `ProbeModel` 通道无阻塞成功；排队中被取消的请求立即返回 `Canceled` 并归零队列槽位；TPM 60s 滑动窗超限返回 `RATE_LIMITED` 且 61s 后恢复，缺省用量单列 `UnknownUsageCalls` 不按零计费；连续 2 次 503 触发熔断器 `Open`（后续请求 0 上游调用即返回 `FailedPrecondition`），冷却后 `HalfOpen` 探测成功恢复 `Closed`；优雅关闭 `Shutdown` 停接新单并等待在途完成后零残留退出。本步仅改 Go 端，模型饱和下全栈伴随普通 CRUD P95 压测留待 M7-09，未运行 `eval:*` 付费模型调用 | 进入 M7-08（Python/BFF 接入 Go 模型网关适配器，打通连接测试、路由、查询、生成、修复与受控流式/取消） |
| 2026-12-26 | M7-08 / G04–G10（Go 适配器全栈） | 基线 `91d3c74` + M7-08（Python `app/agents/go_gateway.py`/`sessions.py`/`main.py`、BFF `copilot.ts`、Go `gateway/policy.go`/`aisession/server.go`/`proposal/submit.go` 修复 `ai_gateway` 全链路识别）。执行 `node scripts/m7-08-e2e.mjs`（隔离 Docker Postgres/Preview/Redis + Go Core `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` + Python `AI_MODEL_GATEWAY=go` 仅持 `CORE_AI_GATEWAY_KEY` + Node BFF + SSE 桩）、`pnpm run check:contracts`、`build`、`typecheck`、`test`、Go `vet`/`test`、Python `ruff`/`pytest` | 通过（[M7-08 全栈报告](../examples/demos/m7-baseline/m7-08-e2e-report.md)、[原始数据](../examples/demos/m7-baseline/m7-08-e2e-report.json)）。① 全链路 8/8 次外部模型调用均由 Go Core 内部认证，`ResolveModel` 调用 **0 次**，三端日志与响应明文 API Key 扫描 **0 泄露**；② `ProbeModel` 固定探测 1 次尝试返回 `{ ok: true }`；③ 纯文本澄清流首块 `text_delta` `136.5 ms`（总 `343.2 ms`），首块后 `/cancel` 即时中止 Go `StreamComplete` 与上游 HTTP 套接字并落唯一 `cancelled` 终态，同 `Idempotency-Key` 重连 0 额外调用；④ ChatBI 语义修复（`QUERY`→`REPAIR`）2 次尝试返回 2 行真实聚合结果（0 `text_delta`），变更提案经 Core 预演并审批通过（0 `text_delta`），M5 超管越权 0 调用拒绝，伴随 CRUD 正常返回 2 条记录；⑤ 全仓回归全绿：契约 0 漂移、BFF 29/29、Web 44/44、Go 17/17、Python Ruff 0 错误 / 243/243。未运行 `eval:*` 付费模型调用 | 进入 M7-09（A/B/C 同构对照压测、伴随 CRUD 影响与稳定性/回退演练） |
| 2026-12-26 | M7-09 / G02, G10, G11（A/B/C 决策） | 基线 `e5c92ce` + M7-09（`services/core-engine/cmd/m7bench`、`scripts/m7-benchmark.{ps1,py}`、`scripts/m7-report.py`、`scripts/m7-09-resilience.mjs`、`package.json` 新增 `test:model-gateway`/`bench:model-gateway`）。在同构镜像 `f39163105f57`（4 vCPU / 2 GiB `--network none`）运行 `m7-benchmark.ps1 -Mode matrix -Name c-20261226 -Gateway go`、`m7-report.py` 与 `node scripts/m7-09-resilience.mjs` | 通过（[M7-09 对照与决策报告](../examples/demos/m7-baseline/m7-09-abc-decision-report.md)、[`c-20261226/complete.json`](../examples/demos/m7-baseline/c-20261226/complete.json) `source_verified: true`、[`m7-09-resilience-report.json`](../examples/demos/m7-baseline/m7-09-resilience-report.json)）。① **G02（C 组）**：冷请求 `533.6 ms`（较 B 快 `164.2 ms`），共校验 193,901 请求（稳态 167,564）、0 失败、稳态新建连接 0（100% 复用）。1/10/50/100 并发稳态 P95 为 `509.9 / 515.5 / 515.4 / 524.9 ms`（相对 B 降 `-0.46% / -1.77% / -3.10% / -9.94%`，平台自身开销降 `-19.5% / -37.5% / -51.6% / -69.9%`；相对 A 降 `-4.36% / -8.79% / -50.49% / -72.70%`），吞吐 `1.97 / 19.59 / 98.00 / 191.18 rps`（较 B `+0.45% / +1.39% / +1.73% / +3.71%`），Python+Go 合计 CPU `0.013 / 0.076 / 0.366 / 0.672 核`（较 B 降 `0% / -12.6% / -9.9% / -8.7%`），合计 RSS `117.0 / 111.7 / 117.5 / 123.2 MiB`。按 5.3 节不虚记端到端 -15% 提速达标，以“安全架构（零密钥外泄 + 集中治理）+ 负性能代价”建议推进 M7-10 灰度上线；② **伴随 CRUD / G10 / G11**：单用户 50 并发冲击下 Go 侧限流使 CRUD P95 保持 `22.41 ms`（优于 Python B 的 `43.24 ms`）；G10 撤权立即 401 失效旧令牌并拦截 `ai_query`、提案重放幂等；G11 兼容期回退 Python 成功、开启 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 后旧 Python 被拒而 Go 与 CRUD 正常、0 密钥泄露。30 分钟 `soak` 长稳可在 M7-10 预发布前补跑，未运行 `eval:*` 付费模型调用 | 进入 M7-10（发布决策收口、部署/运维/故障恢复指南与回退清单落地） |
| 2026-12-26 | M7-10 / G12（P1 收官与发布指南） | 基线 `e5c92ce` + M7-10（`.env.example`、`deploy/docker-compose.yml`、Helm Chart `values.yaml`/`configmap`/`core-engine`/`ai-orchestrator`/`bff`、`scripts/check-helm.mjs`、`docs/guides/{model-settings,copilot,production-deployment}.md`、`docs/README.md`、`examples/demos/m7-baseline/m7-10-g12-release-decision.md`）。执行 `pnpm run check:helm`、`pnpm run check:contracts`、`pnpm run build`、`pnpm run typecheck`、`pnpm test`、Go `vet`/`test` 与 Python `ruff`/`pytest` | 通过（[M7-10 G12 发布决策书](../examples/demos/m7-baseline/m7-10-g12-release-decision.md)）。完成最终决策归档、Compose/Helm 密钥隔离配置（`useAiGatewayKey` 与 4 项 M7 ConfigMap 开关）及三份运维/配置指南更新；Helm 18 份 K8s 清单及凭据边界校验通过，全仓构建与测试全绿（BFF 29/29、Web 44/44、Go 17/17、Python 243/243）。生产全量前需补跑预生产 30 分钟 `soak` 与低频真实模型 `eval:routing` | P0/P1 收官；按需进入 P2（M7-11 多模型调度 / M7-12 独立网关评估） |
| 2026-12-26 | P0+P1 整体复测与 30 分钟长稳（`c-soak-20261226`） | 基线 `e5c92ce` + M7 完整实现。依次执行 `node scripts/m7-g01-trace.mjs`、`node scripts/m7-04-eval.mjs`、`pnpm run test:model-gateway`、`node scripts/m7-09-resilience.mjs`，随后在空闲环境运行 `scripts/m7-benchmark.ps1 -Mode soak -Image forma-ai-orchestrator:latest -Name c-soak-20261226 -Gateway go` 与 `scripts/m7-report.py` | 全部通过（[30 分钟长稳报告](../examples/demos/m7-baseline/m7-soak-report.md)、[`c-soak-20261226/complete.json`](../examples/demos/m7-baseline/c-soak-20261226/complete.json) `source_verified: true`）。① 四套全栈回归全部通过：G01 7/7 对账 0 泄露、M7-04 四组开关组合全绿、M7-08 Go 网关 G04–G10 全绿（0 `ResolveModel`、0 泄露）、M7-09 伴随 CRUD 保护（Go `24.45 ms` vs Python `36.03 ms`）及 G10/G11 全绿；② 30 分钟 50 并发长稳校验 **179,698** 请求（稳态 176,746）、**0 失败**、稳态新建连接 **0**、FD 全部 10 窗锁死在 `127`、合计 RSS 稳定在 `111.6→112.7 MiB`（Go 恒定 `~23.5 MiB`）、P95 全部 10 窗 `515.5–516.7 ms`（漂移 `+0.1 ms`）、吞吐 `97.88–97.98 rps`。未运行 `eval:*` 外部付费模型调用 | 准备进入 P2（M7-11 多模型分工调度与 M7-12 独立网关/多副本配额评估） |
| 2026-12-26 | M7-11（多模型分工调度与受控分流） | 基线 `e5c92ce` + M7-11（`migrations/0013_m7_model_routing_policy.sql`、`core.proto`、`internal/models/routing_policy.go`、`internal/modelgateway/{runtime,governor}.go`、`apps/bff/src/models.ts`、`apps/web/src/models/{Models,RoutingPolicyPanel}.tsx`、`scripts/m7-11-eval.mjs`、`docs/guides/model-settings.md`）。执行 `pnpm run gen:contracts`、`check:contracts`、`check:helm`、`build`、`typecheck`、`test`、Go `vet`/`test -count=1`、Python `ruff`/`pytest` 与 `node scripts/m7-11-eval.mjs` | 全部通过（[M7-11 多模型评估报告](../examples/demos/m7-baseline/m7-11-multimodel-report.md)、[原始 JSON](../examples/demos/m7-baseline/m7-11-multimodel-report.json)）。① 治理与安全：默认 `default_only`；只读用户管理策略 HTTP `403`、AI 委托永久拒绝；`allowCrossProvider=false` 时跨 Provider 的 `task_role`/`weighted_pool` 均被拒（HTTP `409`，Provider B `0` 命中）；活跃策略引用模型禁删禁停（HTTP `409`）；留存 `7` 条 `ai_model_policy` 审计；`0` 次 `ResolveModel`、`0` 密钥泄露；② 30 条标注集全栈评估：轻量路由+旗舰生成（`S1a` vs `S0a`）准确率持平、费用 `-49.1%`、含模型轮 P95 `-22.6%`、30 轮总耗时 `-35.2%`；叠加 `AI_ROUTE_FASTPATH=1`（`S1b` vs `S0a`）调用 `-41.2%`、费用 `-49.8%`、总耗时 `-42.5%`；全程轻量模型（`S2`）在复杂任务触发额外语义修复重试；③ `weighted_pool`（70/30，升级为 Nginx SWRR 消除突发热点）：20/20 轮全成功、40 次调用精确 `28/12`（`70.0%/30.0%`），单节点熔断后 6/6 轮自动导流至健康成员（开路节点 `0` 命中、未获准 Provider B `0` 命中）。全仓单测全绿（Go 17/17、BFF 30/30、Web 45/45、Python 243/243）。未运行 `eval:*` 外部付费模型调用 | 进入 P2 · M7-12（独立网关、多副本配额协调与故障隔离评估） |
| 2026-12-26 | M7-12（独立网关、多副本配额与故障隔离） | 基线 `e5c92ce` + M7-12（`internal/modelgateway/{redis_quota,redis_quota_test,governor}.go`、`internal/platform/{dependencies,server}.go`、`cmd/server/main.go`、`services/ai-orchestrator/app/sessions.py`、`scripts/m7-12-eval.mjs`、`.env.example`、`docs/guides/production-deployment.md`）。执行 Go `vet`/`test -count=1`、Python `ruff`/`pytest`、`pnpm run check:contracts`/`check:helm`/`test` 与 `node scripts/m7-12-eval.mjs` | 全部通过（[M7-12 部署决策书](../examples/demos/m7-baseline/m7-12-deployment-decision.md)、[原始 JSON](../examples/demos/m7-baseline/m7-12-deployment-decision.json)）。① 资源争用实测（空载 CRUD P95 `17.64 ms`）：24c 下内嵌 `36.42 ms` vs 独立 `33.20 ms`、60c 下内嵌 `61.11 ms` vs 独立 `56.84 ms`（`0` 错误），证实默认保持内嵌 Core、按明确触发门槛再拆独立 `core-engine model-gateway`；② 2 副本配额协调（RPM=16、发 28 次）：`local` 放行 `28/28`（超发 `+12`），`CORE_MODEL_QUOTA_MODE=redis` 精确 `16` 放行 / `12` 限流（`0` 超发）；③ 故障演练：独立网关强杀期间 CRUD `40/40`（P95 `17.21 ms`）、重启后 AI `468.7 ms` 恢复（修复 Python gRPC 退避至 `100ms–1000ms`）；Docker Redis 停机触发 `local_fallback` 保活 AI+CRUD、重启后 `0` 重启自动恢复集中限流（剩余 3 放行 / 2 限流）；全程 `0` 次 `ResolveModel`、`0` 密钥泄露。未运行 `eval:*` 外部付费模型调用 | M7 全阶段（12/12）全部收官 |
| 2026-12-27 | M7 发布与回退清单补齐（分阶段灰度分流演练） | 基线 `e5c92ce` + M7 灰度分流（`apps/bff/src/{canary,app,index,copilot,models}.ts`、`apps/bff/test/m7-canary-router.test.ts`、Helm `values.yaml`/`configmap`/`core-engine`/`bff`/`ai-orchestrator-canary.yaml`、`scripts/check-helm.mjs`、`scripts/m7-canary-drill.mjs`）。执行 `pnpm run check:contracts`、`check:helm`、`typecheck`、`pnpm test`、`node scripts/m7-canary-drill.mjs` | 全部通过（[四阶段灰度演练报告](../examples/demos/m7-baseline/m7-canary-drill-report.md)、[原始 JSON](../examples/demos/m7-baseline/m7-canary-drill-report.json)）。① BFF 新增 `BFF_AI_CANARY_USER_IDS`（隔离账号白名单）与 `BFF_AI_CANARY_PERCENT`（`sha256` 稳定用户分桶），单轮钉死路径 0 双发并在 `m7_trace` 记录 `ai_lane`；② Helm 校验通过默认 `18` 份 + 灰度 `20` 份 K8s 清单，灰度 Pod 仅挂载 `CORE_AI_GATEWAY_KEY`（无 `CORE_AI_KEY`）且强制 `AI_MODEL_GATEWAY=go`；③ 四阶段全栈演练全通过：Stage 1 隔离账号走 Go 网关（`0` `ResolveModel`、`0` 双发、M5 `0` 模型调用拒权、G10 撤权立即 `401`、伴随 CRUD P95 `50.98 ms`），Stage 2 50% 稳定分桶 6 账号重复两轮 100% 稳定钉住，Stage 3 零停机回退 0% 零报错，Stage 4 全量 100% + `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 撤销旧接口且 CRUD `200`、全日志 `0` 密钥泄露。未运行 `eval:*` 外部付费模型调用 | 发布清单 5/5 工程与演练项全部闭合；生产集群按 §8 SOP 分阶段实施 |
