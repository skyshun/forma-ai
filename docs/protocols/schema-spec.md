# 三层元数据与跨服务协议

当前结构定义以 [Zod](../../packages/schema/src/) 和 [Proto](../../contracts/proto/forma/v1/core.proto) 为准。下文标为目标的规则是待实现与验收的契约。Core 认证接口已实现，建模和记录操作待接入。

## 1. 三层共用的版本与示例

[客户 Data](../../examples/schemas/customer/data.json) · [客户 View](../../examples/schemas/customer/view.json) · [客户 Action](../../examples/schemas/customer/action.json) 是可一起校验的完整静态快照，均为 `customers` 第 1 版，已包含导出。它与[动态演示](../../examples/demos/customer-crm-walkthrough.md)是独立用例。

| 层 | 当前主要字段 | 客户样例与目标语义 |
| --- | --- | --- |
| 通用 | `schemaVersion` 固定 `1.0`，`resource` 标识资源，`revision` 为非负整数 | 协议版本与资源版本独立。新建草稿为 0，首次应用为 1，任意一层变化时三层一起升版。拒绝未知协议版本 |
| [Data](../../packages/schema/src/data-schema.ts) | `displayName`、可选 `description`、`primaryKey` 默认 id、`softDelete` 默认 true、非空 `fields`、`indexes` 与 `relations` | 6 个字段。`id` 与 `created_at` 由服务管理。组合索引按 status、created_at 排列。M1 仅单表 |
| 字段 | `name/label/type`、`defaultValue`、`validation`、`index`、`systemManaged`、`deprecatedAt`、`permissionKey` | full_name 必填，phone 必填唯一，status 默认 lead。校验长度、上下界、受限正则和枚举选项。权限键需对应受认可的服务端规则 |
| [View](../../packages/schema/src/view-schema.ts) | `layout=standard_crud_table`、`defaultSort`、`pageSize` 取 10/20/50/100、`filters`、`columns`、`form` | created_at 倒序，每页 20。姓名与手机用 ilike，状态用 eq。列宽 xs/sm/md/lg/auto，状态 badge。表单 drawer 或 dialog，section 内 colSpan 为 1 或 2 |
| [Action](../../packages/schema/src/action-schema.ts) | `actions[]` 包含 id、label、scope、permission、handler，支持 enabled、variant、icon 与 confirm | 新增在 toolbar，编辑和删除在 row。`export_excel` 绑定 `builtin_export` 与 `app:customers:export`，按配置输出 5 列。M4 之前禁用 plugin、webhook 和 batch |
| [Proposal](../../packages/schema/src/proposal-schema.ts) | `CreateProposalInput` 提交变更，`ChangeProposalSchema` 读取结果 | 提交与结果拆分见第 3 节。审批只接受服务端保存的不可变计划 |

### 类型与默认渲染建议

| Data 类型 | PostgreSQL 目标 | 默认输入与显示 |
| --- | --- | --- |
| text / longtext | text | input / textarea，纯文本转义 |
| integer / decimal | integer / numeric | number_input。精确小数以十进制字符串跨端传值，先增加对应默认值与精度测试 |
| boolean | boolean | switch 与 boolean_tag |
| date / datetime | date / timestamptz | date_picker / datetime_picker，日期用 ISO 日期，时间点以 UTC 传输 |
| enum | text 与受控 CHECK | select 与 badge，选项 value 唯一且覆盖默认值 |
| json | jsonb | textarea，限制深度与字节数，解析通过才提交 |

## 2. Go 端必须复核的语义

1. 标识符符合 `^[a-z][a-z0-9_]{1,62}$`，禁止 `pg_`、`sys_` 和冲突的系统列名。固定 `app_data`，标识符按 PostgreSQL 规则引用，值参数化。主键存在且有效，字段、索引、动作 ID 各自唯一，索引引用有效字段。系统字段由 Core 生成或按固定模板核对。
2. 目标快照的三层资源和版本一致。列、默认排序、筛选、表单、导出列均引用有效且有权字段。操作符、控件与字段类型匹配。停用字段时列出全部依赖，无法合法清理则拒绝。禁止自定义脚本、样式和未登记处理器。
3. 权限从资源和实际操作推导。create、edit、delete、builtin_export 分别映射 `app:<resource>:create/update/delete/export` 的相应末段。声明值与推导值不一致即拒绝。读取需 read，导出同时需 read 和 export。隐藏按钮不改变后端权限。标有 permissionKey 的字段在策略未配置时默认拒绝读取、筛选、聚合和写入，样例管理员需显式授权。
4. 新建仅接受单个 `create_resource`，嵌套 Data 与外层资源匹配。Go 按字段顺序推导默认表格、适用筛选、可写表单和基础动作。静态样例中的精调布局不要求由模型猜出。修改按序合并且整批原子校验。M1 支持 `add_field`、`deprecate_field`、`upsert_view_column`、`upsert_view_filter`、内置 CRUD 的 `mount_action` 和 `toggle_action`。M3 开放 XLSX。修改约束、表单重排与关系变更需先扩展协议和迁移策略。
5. CRUD 第一版采用单表、id 主键、服务端管理的删除时间，默认排除已删除记录。唯一约束默认覆盖已删除记录，复用同一号码返回冲突。分页 1 起，最多 100 条，排序增加主键作为稳定次序。禁止写入系统列和未知字段。处理并发编辑时加入行版本条件，冲突后提示刷新。

## 3. 提交、预览与审批目标

提交输入 `CreateProposalInput` 只接受以下五个字段。请求头单独传 `Idempotency-Key`。身份、空间、风险、SQL、审批状态、ID 和时间由 Go 确定。`ChangeProposalSchema` 是只读结果契约，状态、风险、预览 SQL 和 Diff 必须显式给出。

```json
{
  "schemaVersion": "1.0",
  "resource": "customers",
  "baseRevision": 1,
  "summary": "为客户列表增加导出 Excel 按钮",
  "operations": [{
    "op": "mount_action",
    "action": {
      "id": "export_excel",
      "label": "导出 Excel",
      "scope": "toolbar",
      "permission": "app:customers:export",
      "handler": {
        "kind": "builtin_export",
        "format": "xlsx",
        "columns": ["full_name", "phone", "company", "status", "created_at"]
      }
    }
  }]
}
```

此请求针对尚未挂载导出的动态演示第 1 版。响应至少包含 `proposalId`、`baseRevision`、`planHash`、`expiresAt`、`status`、三层结构化 Diff、`riskLevel`、影响说明和 `dryRunSqlPreview`。纯动作变更预览 SQL 为空。确认必须回传 ID、基准版本与摘要，禁止回传可执行 SQL。审批和回退均遵循[提交事务](../architecture/system-tables.md)。

### M1-0 传输约定

- Login 返回 access_token 与 UTC 到期时间。用户与空间取自已认证上下文。提交、批准和驳回请求原 workspace_id 的字段编号与名称已保留，旧客户端须重新生成。
- 创建与回退的 Idempotency-Key 映射至 idempotency_key。CreateProposalRequest.proposal_json 只传 UTF-8 提交 JSON。ProposalSummary 中 proposal_json 为服务端明细，diff_json 为 data、view、action 三组变化。每项含 path、kind 和 description。摘要为 64 位小写十六进制 SHA-256，时间使用 UTC。
- 批准或驳回时，路由 ID 与请求体合并后分别按 ApproveProposalInput 或 RejectProposalInput 校验。基准 0 表示新建，不能将缺失的可选 Proto 标量当作 0。回退请求合并路由资源与 baseRevision、targetRevision 再校验。RPC 处理器须独立重验身份、字段存在性、幂等键、快照和摘要。当前已接入认证处理器，提案处理器待实现。

## 4. 接口缺口与目标映射

| Web → BFF 目标 | Core 或 Python | 当前差距 |
| --- | --- | --- |
| `POST /api/login` | Core Login、VerifyToken、CheckPermission | Core 已实现登录、验签、权限检查和 IssueDelegation，见[认证约定](../guides/core-auth.md)。BFF 待接入。身份与空间从认证上下文取，忽略或拒绝冲突的请求字段 |
| `GET /api/resources`、`GET /api/resources/{r}` | ListResources、GetResourceSchemas | 已声明，待实现授权投影与版本读取 |
| `POST /api/proposals`、`GET /api/proposals/{id}` | CreateProposal、GetProposal | 已声明详情读取、幂等键和摘要。预演错误映射待实现。DryRunDiff 作为 Go 内部预检步骤 |
| `POST /api/proposals/{id}/approve` 或 `/reject` | ApproveAndApplyProposal、RejectProposal | 批准和驳回均带摘要和显式基准版本，审计与重放待实现 |
| `POST /api/resources/{r}/rollback-proposals` | 新增 CreateRollbackProposal | 已移除旧 RollbackResource，新接口只返回提案。目标版本须早于当前版本 |
| `/api/resources/{r}/records` 与 `/{id}` | ListRecords、CreateRecord、UpdateRecord、DeleteRecord | 已声明列表、新增、修改、删除。补行版本与结构化筛选。详情按需另增 |
| `POST /api/chat` | BFF → Python HTTP SSE，Python → Core gRPC | 补会话读写、受限 Query 和授权目录，验证事件后适配前端流协议 |
| `POST /api/resources/{r}/actions/{id}` | Core 授权，BFF → Python 文件流，Python → Core 分页读 | 补导出授权和行流。M4 再增任务创建、状态、租约与下载授权 |

所有业务调用传播 requestId、截止时间和取消信号。REST 错误体带 code、message、fieldPath、requestId 和 retryable。未认证映射 401，拒绝 403，版本或幂等冲突 409，语义错误 422，限流 429，依赖不可用 503，超时 504。客户端不接收数据库原始错误。

SSE 使用 fetch 读取 `text/event-stream`，事件含 requestId、seq、type、payload。类型限 text_delta、tool_status、query_result、proposal_ready、error、done。结果卡仅接受指标、表格与柱状图数据，proposal_ready 仅传引用。流已开启时用 error 事件表达失败，终止后禁止继续发送。断开取消未完成查询，已提交的提案按 ID 查询，不自动重放写操作。

## 5. 多语言同步

- `pnpm run gen:json-schema` 由 Zod 导出 Draft 7。`pnpm run gen:proto` 按 [Buf 配置](../../contracts/proto/buf.gen.yaml) 生成 Go 和 TS 桩，Python 使用锁定的 grpcio-tools 生成。服务端启动时嵌入与编译校验文件在 M1-3 接入，Pydantic 适配在 M3-1 实施。
- `pnpm run check:contracts` 在临时目录生成并比较 JSON 和三端产物，不写工作区。CI 对已有 Proto 基线运行 buf breaking。字段扩展保持旧 tag，移除后保留编号和名称。
- [共享用例](../../contracts/fixtures/proposals.json)已覆盖登录、提交、批准、驳回、回退与预览的接受或拒绝结果。Go 和 Python 在 Draft 7 外补充跨字段约束。M1-3 再扩展默认值和错误路径的一致性检查。正例覆盖客户快照和上述 Patch。反例覆盖保留前缀、重复字段、无选项枚举、错误排序、跨资源引用、伪造结果、未知控件与权限错配。自定义 refine 和默认值需要单独实现与验证。
