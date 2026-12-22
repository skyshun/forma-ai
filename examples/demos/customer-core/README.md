# M1-6 客户管理 gRPC 验收

[TestCustomerLifecycle](../../../services/core-engine/internal/crud/customer_lifecycle_test.go) 直接读取[客户 Data](../../schemas/customer/data.json) 和 [requests.json](./requests.json)。同一个管理员会话通过 Go 生成的 gRPC 客户端调用 Auth、Proposal、Registry 和 CRUD 服务。测试用进程内连接传输 gRPC 请求，主库和预演库是两个独立的 PostgreSQL 测试数据库。全程使用合成客户数据。

## 运行

按[本地开发指南](../../../docs/guides/local-development.md)准备独立 PostgreSQL 16 测试实例，实例已创建 `forma_core` 角色。将 `FORMA_TEST_ADMIN_URL` 指向具备建库权限的测试账户。从仓库根目录运行以下命令。

```sh
cd services/core-engine
go test -mod=readonly -count=1 -v -run '^TestCustomerLifecycle$' ./internal/crud
```

检查输出中有 `--- PASS: TestCustomerLifecycle` 和三行版本记录。未设置数据库变量时用例显示 `SKIP`，不能计为通过。测试退出时清理临时数据库。此用例使用 Registry 的 PostgreSQL 读取路径，无需 Redis、BFF 进程或模型密钥。

## 调用顺序

[Proto 定义](../../../contracts/proto/forma/v1/core.proto)中的 `proposal_json`、`payload_json`、`filters_json` 传 UTF-8 JSON 字节。下表中的键来自 [requests.json](./requests.json)。ID、版本和摘要从前一步真实响应中读取。调用时携带 BFF 服务身份与人工登录凭据，见[认证指南](../../../docs/guides/core-auth.md)。

| 步骤 | 请求 | 可核对的结果 |
| --- | --- | --- |
| 1 | 将 Data 的 `revision` 改为 0，以唯一操作 `create_resource` 调用 CreateProposal，基准版本为 0 | 提案为 `pending`，有建表 SQL。业务表和 Registry 目录项均不存在 |
| 2 | GetProposal 读取审批卡，按下方示例调用 ApproveAndApplyProposal | 发布第 1 版。GetResourceSchemas 返回公司字段、列表列、筛选器与表单项 |
| 3 | CreateRecord 依次提交 `createAlpha`、`createBeta`。用 `editAlpha` 更新甲，再软删除乙，两次操作均传 `expected_row_version=1` | ListRecords 按手机号升序查询，仅返回甲，行版本为 2。重复提交 `createAlpha` 得到 `ALREADY_EXISTS` |
| 4 | 以 `deprecate` 为 CreateProposal 的正文，读取审批卡并确认 | 第 2 版不显示公司字段，没有物理删列。用 `editGamma` 尝试修改甲的公司或按 `companyFilter` 查询均得到 `INVALID_ARGUMENT` |
| 5 | CreateRecord 提交 `createGamma` | 新增成功。甲、丙的列表项均不含 `company`，甲的原公司值仍保存在数据库中 |
| 6 | 将 `rollback` 解码为 CreateRollbackProposalRequest，提交后再次确认 | 基准为 2，目标为 1。确认后发布第 3 版，甲的公司值恢复可见，丙的公司值为 `null`，乙仍为软删除 |
| 7 | 用 `editGamma` 更新丙，传 `expected_row_version=1`。以 `companyFilter` 为 ListRecords 的筛选条件 | 只命中丙，行版本为 2。原第 1、2 版历史未改写 |

## 请求与响应示例

审批时使用服务端审批卡中的三个值，首次建表的 `base_revision` 必须显式传入 0。以下为测试中使用的 Go 客户端调用形式。

```go
approved, err := proposals.ApproveAndApplyProposal(ctx, &pb.ApproveAndApplyProposalRequest{
    ProposalId: card.ProposalId, BaseRevision: card.BaseRevision, PlanHash: card.PlanHash,
})
```

回退审批成功后，响应中的 `result` 含以下字段。

```json
{"resource":"customers","new_revision":3,"status":"applied"}
```

在第 3 版补填丙的公司后，查询请求和响应中的关键字段如下。示例仅展示业务断言所需字段，省略动态 ID、时间和手机号。

```go
page, err := records.ListRecords(ctx, &pb.ListRecordsRequest{
    Resource: "customers", Page: 1, PageSize: 10,
    FiltersJson: []byte(`[{"field":"company","operator":"ilike","value":"丙示例"}]`),
})
```

```json
{"total":1,"items_json":[{"full_name":"丙","company":"丙示例公司","status":"lead","row_version":2}]}
```

## 失败与审计

[数据库断言](../../../services/core-engine/internal/crud/customer_assertions_test.go)对比失败前后的业务行、当前快照、版本历史和提案。回退时测试额外在临时库加约束，令版本写入失败一次。请求 `customer-blocked-restore` 返回 `FAILED_PRECONDITION`，原提案保持待审批，第 2 版仍然生效。移除约束后，用原审批卡成功发布第 3 版。

各写入与指定的失败请求都按 `x-request-id` 核对唯一审计、调用人、服务、方法、资源与结果。三次确认的审计还要匹配提案 ID、计划摘要和版本。第 3 版的 `restored_from_revision` 为 1，三层配置除版本号外与第 1 版一致。
