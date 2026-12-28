# M7 业务复测整改清单与复验标准

2026-12-27 ｜ [原开发计划](./m7-model-gateway.md) · [冻结验收标准](../examples/demos/m7-baseline/m7-01-frozen-spec.json) · [原发布决策](../examples/demos/m7-baseline/m7-10-g12-release-decision.md)

**复验状态（2026-12-27 整改后更新）：** 两项 P0（R01、R02）、三项 P1（R04、R05、R06）及两项 P2（R07、R08）代码与本地/真实默认模型复验已全部完成；R03 已通过独立 `ModelDB`/`AuditDB` 连接池与 1-RTT 批量查询将 50 独立用户 Go 负载下 CRUD 读 P95 由 `38.23 ms`（`+185.5%`）压降至 `14.23 ms`（`+3.72 ms` / `+35.4%`，优于 Python B 组 `20.66 ms`），CRUD 写 P95 压降至 `12.32 ms`（`+1.32 ms` / `+12.0%`）。待隔离 K8s 集群实测无旧键滚动替换、Linux 容器 SIGTERM 排空及在独立资源预算下确认 R03 相对增幅后，即可按 §8.1 推进受控灰度与更新 G12 发布决策。

本次复测基于 `e5c92ce` 及当时工作区尚未提交的 M7 实现。真实模型为已配置的 `gemini-helium`，浏览器使用隔离账号和合成数据。故障、并发和跨供应商场景使用模型桩。以下均为待办，临时测试脚本通过的项目仍需在仓库标准入口复验。

## 一、整改顺序

| 优先级 | 任务 | 影响范围 | 完成依据 |
|---|---|---|---|
| P0 | R01 恢复仅使用网关身份时的 Excel 导出 | 导出、审批、Python、Core | 浏览器实际下载并校验工作簿 |
| P0 | R02 消除全量部署对旧密钥的强制依赖 | Helm、Core、部署手册 | 无旧密钥时新建、滚动替换均成功 |
| P1 | R03 降低 AI 并发对普通业务的影响 | BFF、Core、数据库 | 同版本列表读取 P95 增幅 ≤10% |
| P1 | R04 修正压力测试计数和长稳校验 | G02、G09、G11 | 超标或样本不完整时检查失败 |
| P1 | R05 修复模型配置与 Copilot 标准回归 | 模型桩、浏览器测试 | 原始命令全部通过 |
| P1 | R06 验证多轮意图、资源和实际动作 | 路由、生成、审批、评测 | 追问命中正确资源，动作符合用户需求 |
| P2 | R07 完善加权模型池编辑 | 模型管理界面 | 支持 2–8 个有效成员及权重校验 |
| P2 | R08 区分策略保存和实际生效 | Web、BFF、运行配置 | 当前通道与生效范围可见 |

## 二、P0 发布阻断

### R01　审批后能看到导出按钮，点击却返回 503

**复现路径**　启用 Go 网关并设置 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`，AI 服务仅持有 `CORE_AI_GATEWAY_KEY`。在客户表录入两种状态的数据，要求 AI 按客户状态统计人数，再要求增加 Excel 导出按钮。确认查询返回两组、人工审批后版本从 v1 升至 v2，进入客户管理点击导出。

| 测试配置 | 实际结果 |
|---|---|
| 当前 Python 路径 | HTTP 200，下载 5,118 字节的 XLSX，含工作表 |
| Go 全量切换，仅网关身份 | 真实模型流程与独立导出测试均复现 HTTP 503，错误码为 `EXPORT_UNAVAILABLE` |
| Go 关闭旧解析，隔离环境保留两套服务身份 | 过滤、空表、权限拒绝、版本冲突及行数边界通过 |

[BFF 导出入口](../apps/bff/src/exports.ts#L50)调用 Python。[导出模块](../services/ai-orchestrator/app/exports.py#L61)固定读取 `CORE_AI_KEY` 并声明 `ai` 身份，与[全量部署的身份选择](../deploy/helm/forma/templates/ai-orchestrator.yaml#L75)冲突。Core 侧 [CanExport](../services/core-engine/internal/gateway/policy.go#L79) 已使用 `p.IsAIService()` 同时放行 `ai` 与 `ai_gateway`，只需复用 [sessions.py](../services/ai-orchestrator/app/sessions.py#L518) 的统一服务身份/密钥选择逻辑（并复用共享 gRPC channel 替代每次导出新建连接）。**保持旧模型解析接口关闭。**

- [x] 在仅网关身份下，从提案、审批走到实际下载，核对表头、行数、过滤结果和工作表内容。已扩充[现有仅检查按钮的步骤](../scripts/copilot-browser.mjs#L109)（含真实下载与 `openpyxl` 表头/行数据校验），并在 [m7-08-e2e.mjs](../scripts/m7-08-e2e.mjs)（`pnpm run test:model-gateway`）及真实默认模型（`gemini-helium`）全链路中验证仅 `CORE_AI_GATEWAY_KEY` 下载返回 HTTP 200（`5,126–5,208` 字节合法 XLSX）与旧版本 `409` 拒绝。
- [x] 验证空表仅有表头、5,000 行成功、5,001 行拒绝、未授权用户被拒、版本过期冲突、临时文件清理和审计记录（`pnpm run test:export` 与 `pytest tests/test_exports.py`）。
- [x] 同时回归 Python 兼容模式。两条路径均不得绕过资源、动作、版本、过滤条件和字段权限校验（Python 模式下仅配 `CORE_AI_GATEWAY_KEY` 仍按预期 fail-closed 返回 503）。

### R02　按部署指南删除旧密钥后，Core 仍要求旧键

[部署指南 §8.1](./guides/production-deployment.md#L120)允许全量切换后移除旧键。以 `config.aiModelGateway=go`、`secrets.useAiGatewayKey=true`、`config.coreDisableLegacyModelResolve=1` 且关闭灰度渲染时，AI 仅要求新键，[Core 模板](../deploy/helm/forma/templates/core-engine.yaml#L98)仍强制引用新旧两键（与 [values.yaml](../deploy/helm/forma/values.yaml#L13) 注释矛盾）。新 Pod 会因缺少 Secret 键无法启动。另经核查，Go Core 二进制在仅配 `CORE_AI_GATEWAY_KEY` 时已可启动，但若 `CORE_AI_KEY` 与 `CORE_AI_GATEWAY_KEY` 同时为空或已禁用旧解析却缺 `CORE_AI_GATEWAY_KEY`，[LoadConfig](../services/core-engine/internal/gateway/tokens.go#L61) 未在启动期 fail-fast。

- [x] 对齐 Helm（[core-engine.yaml](../deploy/helm/forma/templates/core-engine.yaml#L98)）、Core 启动校验、[scripts/init-auth.mjs](../scripts/init-auth.mjs#L16) 和[部署手册](./guides/production-deployment.md#L120)。明确 Python 兼容、双轨灰度/过渡、Go 全量撤销三种模式的服务身份；仅在 `useAiGatewayKey=true` + `canary=false` + `coreDisableLegacyModelResolve=1` 时从 Core 移除旧 `CORE_AI_KEY` 引用，保留滚动升级过渡期双键兼容。
- [x] Core 启动时补充 fail-fast 校验（[tokens.go](../services/core-engine/internal/gateway/tokens.go#L83)）：至少配置一个 AI 服务密钥；开启 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 时必须存在有效的 `CORE_AI_GATEWAY_KEY`（已加单测 [model_gateway_g06_test.go](../services/core-engine/internal/gateway/model_gateway_g06_test.go#L201)）。
- [x] 扩展 [Helm 检查](../scripts/check-helm.mjs#L223)，加入过渡双键与全量无旧键模式（`18 default + 20 canary + 18 full-cutover` 全部通过）。
- [ ] 在隔离 K8s 集群验证新建和滚动替换，检查就绪状态、模型探测、普通 CRUD、审批及 R01 下载（本机一次性隔离栈已验证 Core 无旧键启动、真实默认模型探测、CRUD、审批、R01 下载及旧 `ResolveModel` 被拒）。
- [x] 验证撤销前与撤销后的回退步骤（`m7-canary-drill.mjs` 与 `m7-09-resilience.mjs`）。撤销后仅回退至已验证的 Go 版本，禁止重新开放旧解析接口。

## 三、P1 性能与验收可信度

### R03　降低普通列表在 AI 负载下的尾延迟

下表每个条件采样 120 次客户列表读取。P95 单位为毫秒，增幅相对同一轮无 AI 负载的基线。新增、修改和删除的耗时尚未单独测量。

| 场景 | 空闲 | Python 压力下 | Go 压力下 | Go 增幅 |
|---|---:|---:|---:|---:|
| 同一账号 50 会话，第 1 轮 | 14.24 | 31.04 | 23.41 | +64.40% |
| 第 2 轮 | 13.48 | 30.59 | 23.22 | +72.26% |
| 第 3 轮 | 13.46 | 54.20 | 27.15 | +101.71% |
| 50 个独立账号，补测 1 轮 | 13.39 | 32.96 | 38.23 | +185.51% |

同一账号三轮增幅中位数为 **72.26%**。独立账号场景的 Go 请求完成 214 轮，未出现错误终态，普通列表仍超标。另实跑 `m7-12-eval.mjs` 在 60 并发下测得内嵌 Core CRUD P95 为 `78.70 ms`、独立网关为 `56.35 ms`（差 `22.35 ms`，相对空闲 `19.73 ms` 均大幅上升），表明除 BFF/数据库外，高并发下 Core 进程内争抢也需排查。要分别测量单账号公平限流和多人正常负载。

- [x] 分段记录 BFF 总耗时、Core `ListRecords` RPC 与 CRUD 写耗时，定位到共享 16 连接池、单 RPC 多次顺序查询与读审计同步 WAL fsync 为主要瓶颈；已落地 `CORE_DB_MAX_CONNS=40`、独立 `ModelDB`（8）与读 OK 审计 `AuditDB`（8，保持写入前同步可见，所有变更与失败审计维持 `synchronous_commit=on`）、`s.principal` 三表单 RTT `pgx.Batch` 与 `crud.run` 单 RTT `set_config` 合批。
- [ ] 同版本、同数据、同资源预算对照空闲与 AI 负载。单机混合压测下，50 独立用户 Go C 的 CRUD 读 P95 已从 `38.23 ms`（`+185.5%`）降至 **`14.23 ms`**（相对空闲 `10.51 ms` 增 `+3.72 ms` / `+35.4%`，Core RPC `6.98 → 9.28 ms`，优于 Python B 组 `20.66 ms`），CRUD 写 P95 为 `12.32 ms`（`+1.32 ms` / `+12.0%`）；单账号 50 会话突发读 P95 为 `13.00 ms`（`+2.49 ms`）。受单机六进程共享 CPU/事件循环限制，相对增幅仍高于 `+10%`（`1.05 ms` 预算），待在独立容器/多核预算环境以 `node scripts/m7-09-resilience.mjs --enforce-crud-gate` 复验。
- [x] 按原计划复测 100 并发卸载恢复（`m7-09-resilience.mjs`：`545` 轮完成、`0` 畸形终态，卸载后 CRUD `200` 与模型探测 `200` 即刻恢复）。

### R04　让压力与长稳报告能识别失败

[压力脚本](../scripts/m7-09-resilience.mjs#L431)当前用同一管理员创建 50 个会话，依赖 session 事件计数。补测同一账号时，Go 返回 112 个完成终态、70 个 `RATE_LIMITED`，HTTP 均为 200。[报告复核脚本](../scripts/m7-report.py#L54)检查单窗最低时长，但没有对长稳窗口总数和并发档做完整断言。

- [x] 按最终 SSE 事件统计成功、限流、取消、超时及其他错误（[m7-09-resilience.mjs](../scripts/m7-09-resilience.mjs) `classifySseTurn`）。每轮严格校验唯一终态，限流不计入成功吞吐，并已加入 HTTP 200 携带 `RATE_LIMITED` 错误终态的回归断言。
- [x] [m7-report.py](../scripts/m7-report.py) 已强化校验：长稳模式强制校验 `10` 个 `50` 并发且至少 `180s` / `100` 轮的窗口及失败率 `≤1%`，矩阵对比新增 `--enforce-gates` 在失败率或延迟退化超标时返回非零退出码。
- [ ] 按窗口记录 CPU、RSS、文件描述符、连接、线程或 Go 协程、排队与伴随 CRUD；Windows 宿主下 SIGTERM 直接终止进程，需在 Linux 容器环境补做 SIGTERM 在途排空与重启复验。

### R05　修复标准业务回归入口

原计划第 7 节的七项业务入口中五项通过。以下两项仅在临时适配后通过，仓库原脚本仍需修复。

- [x] `pnpm run test:models` 已通过。已更新[模型桩](../services/ai-orchestrator/tests/model_stub.py#L39)，解析结构化 `question` / `lastResource` / `canPropose` 并匹配新版生成系统提示，完整验证切换、重启、清空默认、权限、脱敏及审计。
- [x] `pnpm run test:copilot` 已通过。已更新[copilot-browser.mjs](../scripts/copilot-browser.mjs#L104)：等待审批接口 HTTP 200 并读取实际 revision `2`、点击导出并解析校验真实下载的 XLSX 表头与行数据、等待退出完成并验证只读账号被拒且 `0` 新增提案。
- [x] 回归已保留首次失败记录（R05 原文）与修复后标准命令全通结果，未放宽业务断言。

### R06　区分完成响应、路由命中与业务动作正确

[多模型脚本](../scripts/m7-11-eval.mjs#L144)读取蛇形字段，服务实际发送 [`lastResource`](../services/ai-orchestrator/app/agents/gateway.py#L1324)。原始五组策略各完成 30/30，路由准确度只有 28/30。临时桩读取正确字段后均恢复 30/30，模拟费用降幅也从 49.8% 变成 45.6%。该估算不代表真实账单。

- [x] 已修复 [m7-11-eval.mjs](../scripts/m7-11-eval.mjs#L144) 读取 `lastResource` 及 Q07 `count`（`order_count`）映射；Q07、C06、A07 及全部 30 条用例在五组策略下路由准确率均达 `30/30`。
- [x] 已修正 [m7-11-eval.mjs](../scripts/m7-11-eval.mjs#L222) 打印按钮响应为能力边界澄清（不建提案、不伪造导出动作），与真实默认模型（`gemini-helium`）实测行为一致。
- [x] 已分开报告并强制断言请求完成率（`30/30`）、路由准确率（`30/30`）、任务语义准确率（`30/30`）与估算费用（修正后 `S1a vs S0a` 费用 `-45.0%`，`S1b vs S0a` `-45.6%`）。

## 四、P2 管理体验

### R07　允许添加第 3 至第 8 个分流成员

浏览器验证了任务分工、70/30 分流、重开回显、重复成员被拒及重置默认。启用三个模型时，[前端](../apps/web/src/models/RoutingPolicyPanel.tsx#L91)仅初始化两个槽位，界面没有新增入口。[BFF](../apps/bff/src/models.ts#L36)允许最多八项。

- [x] [RoutingPolicyPanel.tsx](../apps/web/src/models/RoutingPolicyPanel.tsx) 已支持添加/移除分流成员（2–8 个已启用模型）、实时重复项与 1–100 整数权重校验及预计占比展示。
- [x] 单测 [models.test.tsx](../apps/web/test/models.test.tsx) 已覆盖 2/3/8 个成员添加、第 9 个禁用、重复成员拦截、跨商显式勾选及保存回显。

### R08　展示策略保存状态与实际服务通道

[当前保存提示](../apps/web/src/models/RoutingPolicyPanel.tsx#L115)在 Python 默认路径也可能使管理员误以为 Go 调度已接管流量。

- [x] AI `/healthz`（[main.py](../services/ai-orchestrator/app/main.py#L86)）与 BFF `/api/models/routing-policy`（[models.ts](../apps/bff/src/models.ts#L56)）已提供脱敏的 `runtime` 状态（`primaryGateway`、`canaryEnabled`、`canaryPercent`、`canaryAllowlistCount`、`effectiveScope`，零密钥零内部 URL）；前端面板分开展示策略保存态、当前生效通道与灰度范围。
- [x] BFF 单测 [m7-11-routing-policy.test.ts](../apps/bff/test/m7-11-routing-policy.test.ts) 已覆盖 Python 兼容、双轨灰度、Go 全量、回退 Python 与不可达（`unknown`：“策略已保存，生效状态待确认。”）五种状态；真实默认模型 Go 全量实测核对返回 `effectiveScope: "go_full"`。

## 五、复验与发布决策

**本轮证据边界**　新跑的 1、10、50、100 并发短测共 1,833 次成功。另复算历史 A/B/C 与 30 分钟长稳原始数据共 657,423 次，归档请求零失败。历史 50 并发下，优化 Python B 到 Go C 的端到端 P95 从 531.8 降至 515.4 ms（降低 3.10%），吞吐从 96.33 增至 98.00 轮/秒（提高 1.73%）。两项均未达冻结提速门槛。当前候选版本的正式三轮矩阵和 30 分钟长稳尚待重跑。

1. **先验证发布阻断。** 按 R01、R02 完成三种配置的启动、业务下载、权限和回退测试。保留渲染清单和下载断言。
2. **再验证原始入口。** 执行[规划第 7 节](./m7-model-gateway.md#L154)的构建、契约、单测及七项业务回归，补跑 `pnpm run test:export`、`pnpm run test:model-gateway` 和 `pnpm run check:helm`。有 Helm CLI 时执行原生 lint 和 template。本轮仅使用 Go 模板与 PyYAML 渲染。
3. **复验安全和恢复。** 重跑 G01、M7-04、M7-09、灰度、M7-11 与 M7-12。保留缩小行范围后历史隐藏、撤权、重连幂等、跨供应商拒绝、双副本配额和故障恢复用例。越权执行、凭据泄露、重复提案、跨会话串写均须为零。
4. **按修正后的口径复测性能。** 使用[断网模型桩与压测方法](../examples/demos/m7-baseline/README.md#L85)，真实付费模型仅使用已配置的默认模型做低频业务抽测。注意：冻结桩固定耗时 `500 ms`，而优化 Python B 组 50 并发端到端 P95 已降至 `531.8 ms`（`96.33 rps`），即使平台开销降至 `0 ms`，端到端 P95 理论最大降幅仅 `-5.98%`、吞吐最大增幅仅 `+3.81%`，原“端到端 P95 降低 ≥15% 或吞吐提高 ≥20%”在 500 ms 桩下数学不可达。因此性能评审须区分**平台纯开销（`total_ms - stub_ms`）降幅**与端到端表现，且按 §5.3 核对硬性稳定性门槛：单用户与目标档 P95 恶化 ≤5%、非预期失败率 ≤1%（相对 B 增幅 ≤0.2 个百分点）、普通 CRUD P95 增幅 ≤10%。
5. **更新 G12。** 记录候选提交、环境开关、执行命令、原始结果、失败原因和复验日期。若端到端受 500 ms 上游耗时支配未达原提速阈值，明确按 §5.3 记录**基于零密钥外泄与集中治理的安全架构推进依据**及实测平台开销/性能代价。P2 体验项可随本轮一并验收。

本机详细报告位于 `tmp/m7-qa-1227/M7-acceptance.md`，配套证据为 `tmp/m7-qa-1227/M7-evidence.zip`。两者位于临时目录，团队复验时应将脱敏结果归档至对应候选版本，避免覆盖既有证据。
