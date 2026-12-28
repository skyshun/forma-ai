# M7-11 · 多模型分工调度与受控分流评估报告

生成时间：2026-12-27T13:40:25.857Z ｜ 评测集：[`examples/demos/ai-routing/cases.json`](../../ai-routing/cases.json)（30 条冻结标注用例，经真实 BFF → Python → Go 大模型网关全栈执行，`CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 且 Python 无 `CORE_AI_KEY`）。

> **测试口径透明说明**：本报告使用隔离的双 Provider 本地确定性分级桩（Provider A 模拟旗舰模型，Provider B 模拟轻量模型；墙钟延迟按真实旗舰/轻量档约 10× 比例缩放便于全栈回归，费用按参考单价表估算：`flagship-pro` $2.50/$10.00 per 1M tokens，`mini-router` $0.15/$0.60 per 1M tokens）。**未调用外部真实付费模型（`eval:*`）**。

## 1. 同一标注集五组策略对比（质量、延迟、成本）

| 策略 | 请求完成率 | 路由准确率 | 任务语义准确率 | 总模型调用（路由/生成/修复新增） | 含模型轮 P50 / P95 | 30 轮总耗时 | 估算总费用 / 千轮费用 | 模型分布 |
| --- | :---: | :---: | :---: | --- | ---: | ---: | ---: | --- |
| `S0a_flagship_default_fp0` | 30/30 | 30/30 | 30/30 | 36（23 / 13 / +0） | 773.3 / 891.8 ms | 14610.8 ms | $0.13256 / $4.42 | `{"flagship-pro":36}` |
| `S0b_flagship_default_fp1` | 30/30 | 30/30 | 30/30 | 22（9 / 13 / +0） | 494.2 / 798.7 ms | 11911.8 ms | $0.09539 / $3.18 | `{"flagship-pro":22}` |
| `S1a_light_route_flagship_gen_fp0` | 30/30 | 30/30 | 30/30 | 36（23 / 13 / +0） | 564.7 / 671.7 ms | 9225.9 ms | $0.07293 / $2.43 | `{"mini-router":23,"flagship-pro":13}` |
| `S1b_light_route_flagship_gen_fp1` | 30/30 | 30/30 | 30/30 | 22（9 / 13 / +0） | 500.5 / 598.6 ms | 8361.8 ms | $0.07206 / $2.40 | `{"flagship-pro":13,"mini-router":9}` |
| `S2_light_only_antipattern_fp0` | 30/30 | 30/30 | 30/30 | 39（23 / 16 / +3） | 243 / 404.9 ms | 5294.8 ms | $0.00632 / $0.21 | `{"mini-router":39}` |

### 关键量化结论
- **轻量模型路由 + 复杂模型生成（`S1a` vs `S0a`，`AI_ROUTE_FASTPATH=0`）**：路由准确率维持 `30/30`、端到端 `30/30`，总费用变化 **-45%**，含模型轮 P95 变化 **-24.7%**，30 轮总耗时变化 **-36.9%**。
- **叠加 M7-04 路由快速路径（`S1b` vs `S0b`，`AI_ROUTE_FASTPATH=1`）**：明确单资源请求已被快速路径跳过，轻量路由接管剩余非快速路径（新建表 `C01`、上下文指代 `Q07`/`C06` 等），总费用再降 **-24.5%**，30 轮总耗时再降 **-29.8%**；相比无优化基线 `S0a`，总费用累计降 **-45.6%**、30 轮总耗时累计降 **-42.8%**。
- **反模式警示（`S2` 全程轻量模型）**：虽然单次调用最便宜，但在复杂字段权限查询（`Q03`）与导出动作提案生成（`C03`）上触发了 **+3 次语义修复重试**，且在真实复杂业务表/多字段场景下容易因 schema 幻觉导致生成失败或多次修复抵消低价优势。**结论：轻量模型仅建议用于 `ROUTE`，`QUERY` / `GENERATE` / `REPAIR` 应保留强模型。**

## 2. 获准模型间受控加权分流与故障隔离（S3：`weighted_pool` 70/30）

- **配置**：同 Provider A 下两个获准模型（`flagship-pro` 权重 70 + `flagship-pro-b` 权重 30，`allowCrossProvider=false`）。
- **分流结果**：20 轮并发请求全部成功（20/20），40 次上游调用实测分布为 **28 / 12（70% / 30%）**，未获准的 Provider B 命中 **0** 次。
- **单模型故障隔离（熔断前导流）**：对 `flagship-pro-b` 注入连续 503 触发单模型熔断开路后，后续 6 轮请求 **6/6 全部成功**，由 Go 网关在发包前自动导向同池健康成员 `flagship-pro`（`selection_reason=weighted_pool_steered` 命中 26 次），开路节点收到 **0** 次调用，未获准 Provider B 收到 **0** 次调用。

## 3. 安全治理与禁止静默跨供应商验收

- **默认兼容态**：工作区初始策略为 `default_only`（`allowCrossProvider=false`），升级零行为漂移。
- **仅限有权真人管理员**：普通只读用户 `GET`/`PUT /api/models/routing-policy` 均被拒绝（HTTP `403` / `403`）；AI 委托令牌在 Core RBAC 层永久拒绝管理策略。
- **禁止静默跨供应商**：`allowCrossProvider=false` 时，跨 Provider A/B 的 `task_role`（HTTP `409`）与 `weighted_pool`（HTTP `409`）均被拒绝，Provider B 收到 `0` 次请求；仅当人类管理员显式提交 `allowCrossProvider=true` 后才放行并写入 `sys_audit_logs`（共记录 7 条 `ai_model_policy` 审计）。
- **引用完整性保护**：被活跃策略引用的模型禁止直接删除（HTTP `409`）或停用（HTTP `409`）。
- **零密钥外泄**：全程 `ResolveModel` 调用 `0` 次，三端日志密钥扫描泄漏 `0` 次。

## 4. 决策建议（M7-11 结论）

1. **推荐默认策略**：仓库与新建工作区继续保持 `default_only`（安全零心智负担）。
2. **成本与延迟敏感工作区**：由工作区管理员显式启用 `task_role`（仅将 `ROUTE` 指向经实测通过 30/30 标注集校验的轻量模型，`QUERY`/`GENERATE`/`REPAIR` 保持旗舰模型），并结合 `AI_ROUTE_FASTPATH=1`；**不建议**将轻量模型用于 `GENERATE` / `REPAIR`。
3. **高并发单 Key RPM 受限工作区**：在同一获准供应商内配置多套凭证/部署并启用 `weighted_pool`（`allowCrossProvider=false`），可线性扩展单模型 RPM/并发上限并在单节点熔断时零静默跨商导流。
4. **上线前真实模型复测条件**：在生产启用真实跨模型 `task_role` 前，管理员须用目标轻量模型运行低频受控 `eval:routing` 核验路由准确率（要求 ≥ 95% 且 M5 拒绝/边界 0 放宽）。
