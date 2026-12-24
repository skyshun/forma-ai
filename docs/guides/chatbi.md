# M3-3 只读智能问答（ChatBI）与复验

[Python 只读问答编排](../../services/ai-orchestrator/app/text2sql/qa.py)负责把已路由的只读查询意图转换为受限单表查询计划，交由 [Go Core `QueryService`](../../services/core-engine/internal/readquery/server.go) 校验、编译并在独立低权限只读连接池执行。原始业务行不会回传给外部模型，表格、指标卡和柱状图由服务端确定性生成。当前交付内部接口，Web 对话面板与流式卡片在 M3-5 接入。

## 请求流程

1. 交互入口先使用 `route` 委托调用[路由接口](../../examples/demos/ai-routing/)，取得 `intent=query`、目标 `resource`、`revision`、会话 ID 和最新序号 `last_seq`。
2. 交互入口以同一用户的人工会话调用 `IssueDelegation(scope="query")`，将短时委托作为 Bearer 凭据调用 Python 的 `POST /internal/ai/sessions/{session_id}/query`：

```json
{
  "question": "按客户状态统计人数。",
  "resource": "customers",
  "expected_revision": 1,
  "expected_seq": 2
}
```

3. Python 核对当前会话是否开放、本人持有、是否持有 `query` 委托、最近一轮是否为同资源的 `query` 意图，以及 `expected_seq`、`expected_revision` 是否匹配。随后仅向当前默认模型发送经基础 PII 脱敏的问题及已授权字段的最小结构（字段名、标签、类型与枚举值）。
4. [计划解析器](../../services/ai-orchestrator/app/text2sql/plan.py)校验纯 JSON 结构与本地类型规则后，调用 Go Core `QueryService.ExecuteReadQuery`。
5. Go Core 在 `forma_core` 连接池复核会话、权限、版本，优先检查所有引用字段的 `AllowsField(..., "read", ...)` 权限，再将单表计划编译为参数化 SQL（强制 `deleted_at IS NULL`、上限 `500` 行）。随后在独立的 `forma_readonly` 只读连接池以 `pgx.ReadOnly` 事务和 `5s` 语句超时执行查询。
6. [展示构建器](../../services/ai-orchestrator/app/text2sql/cards.py)按结果结构输出 `visualization`（`metric` / `bar` / `table`）、中文摘要、`table`、可选 `metrics` 或带枚举中文标签的 `chart`。不向模型发送查询结果行，不创建任何提案或页面。

## 安全边界与失败处理

- **只读与资源上限**：`forma_readonly` 角色与 `QueryService` 双重启用只读事务、`statement_timeout = 5s`、`search_path = pg_catalog`，单次结果硬上限 `500` 行，超限时截断至 500 行并返回 `truncated: true`。
- **错误分级**：
  - 结构错误或语义错误（如聚合类型不匹配、未知或已停用字段、非法枚举值）最多额外纠正 **2 次**（合计最多 3 次模型调用），耗尽后返回 `intent=clarify`。
  - **权限错误立即终止**（0 次重试）：Go Core 在所有语义检查之前校验字段权限，未授权字段直接返回 `PERMISSION_DENIED`（HTTP 403）并写入拒绝审计，Python 立即中止且不触发后续模型调用。
  - 查询超时（`DEADLINE_EXCEEDED` -> 504）、上下文过期或版本变化（`ABORTED` -> 409）均不自动重试。
- **委托隔离**：`query` 委托仅允许读取本人会话、授权目录、当前默认模型和执行 `ExecuteReadQuery`，不能调用 `/route`、`/generate`、`ProposalService` 或 `CrudService`。

## 复验

在仓库根目录执行 `pnpm run test:chatbi`。测试在独立 Docker Compose 项目中运行 Go 全包测试（含 `internal/readquery` 真实 PG 集成测试）与 Python 联调，使用固定合成数据（含软删除行）和确定性模型响应验证：

- 柱状图（客户按状态统计，排除软删除行，校验枚举中文标签与 2 次语义修复后第 3 次成功）；
- 指标卡（已付款订单数量与精确小数总额 `2000.75`，排除软删除行）；
- 表格（星河科技客户明细筛选）及 500 行截断标记、5 秒超时、只读事务隔离；
- 3 次连续语义失败返回 `clarify`；只读用户访问未授权 `phone` 字段首轮即返 403、不重试并核对审计记录；
- `query` 委托越权调用 `CrudService` / `ProposalService` 均被拒绝，无任何待审批提案或版本变更。

`pnpm run eval:chatbi` 使用工作区已配置的默认真实模型在隔离项目中运行同一组柱状图、指标卡与表格对账用例（会消耗真实 API 额度）。
