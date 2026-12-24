# M3-2 结构化生成与复验

[Python 编排](../../services/ai-orchestrator/app/agents/generation.py)负责把最近一轮已识别的变更意图转换为待审批提案。它只调用 Core 的普通提案预演接口。人仍需在可信审批页获取计划并确认。当前交付内部接口，Web 对话和流式审批卡在 M3-5 接入。

## 请求流程

1. 交互入口为当前用户取得 `route` 委托，调用[路由接口](../../examples/demos/ai-routing/)并取得 `intent=change` 的结果，保留本轮提问、资源、版本、会话 ID 和返回的最新序号。
2. 交互入口以同一用户的人工会话调用 `IssueDelegation(scope="generate")`。Core 复查建模权限。将这个短时令牌作为 Bearer 凭据调用 Python 的 `POST /internal/ai/sessions/{session_id}/generate`，请求体只包含下列字段。

```json
{
  "question": "给客户表增加一个可空文本字段 channel，标签为渠道，不修改其他内容。",
  "resource": "customers",
  "base_revision": 1,
  "expected_seq": 2
}
```

3. 新建时 `base_revision` 为 0，`resource` 可指定目标标识，传空字符串时由 Data 给出。修改时使用刚才的授权资源与版本。上游应传递本轮原问题，系统只持久化请求引用和意图摘要，不保存原文。Python 校验当前会话是否开放、本人持有、最近一轮是否为变更、序号和修改目标是否匹配。版本或状态已改变时需重新路由。
4. 成功返回 `intent=change`、`proposal_id`、`resource`、`status`、`attempts`、`failures` 和面向用户的提示。只有人工入口能获取详细差异和 SQL。需要澄清时返回 `intent=clarify`，不返回提案 ID。

## 验证及失败处理

- 同一请求使用同一份工作区默认模型配置。输入为经过基础号码、邮箱遮盖的需求、目标资源和必要的已授权字段名、标签及类型。请勿输入凭据或业务行。未选模型、供应商不可用或处于纯规则模式时，生成接口返回 503。
- [本地校验](../../services/ai-orchestrator/app/agents/drafts.py)只接受新建的裸 Data 对象，或修改的非空 Patch 数组。使用共享 JSON Schema 与 Pydantic 检查结构，由服务端填写版本和提案外壳。再校验字段、索引、控件、动作权限和操作顺序。系统字段、全量覆盖、未授权字段引用和未支持的操作不能绕过校验。裁剪后的目录仅供参考，最终合并使用 Core 的权威快照。
- [Go Core](../../services/core-engine/internal/proposal/submit.go)执行隔离预演，成功后在事务中锁定并复核会话、归属、建模与读取权限、序号和意图。幂等键为 `generate:<session_id>:<expected_seq>`。相同输入重复提交返回原提案，同一键不同内容返回冲突。重发生成请求仍可能消耗模型额度。
- 首次生成和修复合计最多 4 次。格式、跨层引用和确定的预演拒绝可修复，只向模型发送固定错误提示。模型明确返回 `null` 时立即澄清。关闭 SDK 内部重试，允许的传输重试受配置和剩余总次数共同限制。模型请求阶段设 45 秒预算，Core 提交超时 12 秒。授权失败、基准冲突和提交结果不明时不自动重试。

## 复验

在仓库根目录执行 `pnpm run test:generation`。使用独立 Docker 项目、随机账号、合成目录和固定模型响应。验证以下路径。

- 新建只生成 Data。修改时依次模拟格式错误、未知字段和不存在的动作，再用合法 Patch 通过第 4 次校验。
- 同一会话轮次重复提交只返回原提案。连续 4 次无效返回澄清。普通路由委托、只读账号和过期序号都不能生成提案。
- 在隔离数据库中核对只有两份待审批提案，未创建供应商业务表，已发布资源版本未改变。测试结束后清理临时项目。

`pnpm run eval:generation` 会消耗真实 API 额度。使用[默认模型隔离评测流程](./model-settings.md)，用规则建立变更上下文，再将两条合成需求发送给真实模型。每条含修复最多 4 次调用，不触及用户工作区的业务数据。

## 2026-12-23 实测记录

模型 `gemini-4-hydrogen`，配置 ID `b337a88d-7f61-497e-8579-db0c9cf1f2b4`，配置版本 4。两条均首次通过，修复 0 次。检查了人工可读的 SQL、差异和目标字段。未执行审批。表中总量为服务商上报的 total_tokens，实际费用未核实。

| 目标与预期 | 结果 | 耗时 | 输入 / 输出 / 总 tokens |
| --- | --- | ---: | ---: |
| 新建 suppliers，文本字段 supplier_name | Data 校验通过，预演后 pending | 2719 ms | 325 / 39 / 597 |
| customers 第 1 版新增可空文本字段 channel | Patch 校验通过，预演后 pending | 3531 ms | 488 / 22 / 711 |
