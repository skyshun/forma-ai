# 三层元数据与跨服务协议

当前结构定义以 [Zod](../../packages/schema/src/) 和 [Proto](../../contracts/proto/forma/v1/core.proto) 为准。Core 已实现认证、Registry 读取、提案审批和动态 CRUD。[BFF REST 接口](../guides/bff-rest.md)已接入。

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
4. 新建仅接受单个 `create_resource`，嵌套 Data 与外层资源匹配。Go 按字段顺序推导默认表格、适用筛选、可写表单和基础动作。静态样例中的精调布局不要求由模型猜出。修改按序合并且整批原子校验。M1 支持 `add_field`、`deprecate_field`、`upsert_view_column`、`upsert_view_filter`、内置 CRUD 的 `mount_action` 和 `toggle_action`。M3 开放 XLSX。M4-1 扩展 `reorder_view_columns`（精确置换现有列并至少保留 1 个可见列）与 `upsert_form_field`（按字段类型白名单更新表单控件与布局，系统字段禁止可写）。修改约束与关系变更需先扩展协议和迁移策略。
5. CRUD 第一版采用单表、id 主键、服务端管理的删除时间，默认排除已删除记录。唯一约束默认覆盖已删除记录，复用同一号码返回冲突。分页 1 起，最多 100 条，排序增加主键作为稳定次序。禁止写入系统列和未知字段。处理并发编辑时加入行版本条件，冲突后提示刷新。

### Registry 读取流程

1. Core 启动时从[共享契约模块](../../contracts/schemas.go)加载 Data、View、Action 三份 Draft 7 文件并编译，任一文件无效则启动失败。构建 Core 时保留仓库相对路径。运行镜像只需要二进制文件。
2. 网关验证服务、用户、受众和工作区，逐请求读取角色。目录按资源名排序，只返回有 `app:<resource>:read` 的摘要。详情使用认证主体的空间和请求的资源名查询。无权限返回 PERMISSION_DENIED。已授权的资源不存在时返回 NOT_FOUND。
3. [详情缓存](../../services/core-engine/internal/registry/cache.go)以 `forma:registry:v1:<workspace>:<resource>:<revision>` 为键，保存三层原始 JSON，15 分钟过期。每次向 PostgreSQL 查询当前版本和内容摘要，匹配才使用缓存。Redis 超时、断线或内容不符时，从同一条 SQL 取回版本和三层快照。PG 不可用时拒绝读取，不以缓存替代授权或版本检查。Redis 仍参与整体就绪探测。
4. [校验器](../../services/core-engine/internal/registry/schema.go)逐层检查结构及资源、版本一致性，补齐默认值并复核跨层引用和权限。内部错误定位到具体字段，例如 `view.columns[0].field`。已发布快照校验失败时 RPC 返回 FAILED_PRECONDITION，避免暴露受限字段及原始内容。
5. [按请求裁剪](../../services/core-engine/internal/registry/project.go)移除停用或无权读取的字段和相关索引、排序、筛选、列、表单项。布局为空时保留只读 id。缺少必填字段写权限时隐藏新增，导出包含不可读列时隐藏该动作。AI 的 catalog 和 route 委托只读目录，动作列表为空。裁剪结果不入缓存，也不能用作提案合并的基准。

## 3. 提交、预览与审批

提交输入 `CreateProposalInput` 只接受以下五个字段。请求头单独传 `Idempotency-Key`。身份、空间、风险、SQL、审批状态、ID 和时间由 Go 确定。`ChangeProposalSchema` 是只读结果契约，状态、风险、预览 SQL 和 Diff 必须显式给出。

```json
{
  "schemaVersion": "1.0",
  "resource": "customers",
  "baseRevision": 1,
  "summary": "暂时关闭客户编辑按钮",
  "operations": [{
    "op": "toggle_action",
    "actionId": "edit",
    "enabled": false
  }]
}
```

此请求针对由 Core 自动推导出 `edit` 动作的客户资源第 1 版。人工会话读取的提案包含 `proposalId`、`baseRevision`、`planHash`、`expiresAt`、`status`、三层结构化 Diff、`riskLevel`、影响说明和 `dryRunSqlPreview`。纯动作变更预览 SQL 为空。导出动作留到 M3。

### 提案执行流程

1. [提交](../../services/core-engine/internal/proposal/submit.go)按空间、提交人和幂等键去重。同键同内容返回原提案，同键不同内容返回 `ALREADY_EXISTS`。从主库读取未经权限裁剪的基准快照，按顺序合并操作并校验目标三层配置。
2. [隔离预演](../../services/core-engine/internal/ddl/preview.go)在独立数据库用临时表重建结构，写入合成数据，执行变更后回滚。主库只读核对目录与约束，预演通过后保存有效期 30 分钟的 `pending` 提案。AI 委托仅能提交普通提案，响应省略 SQL、Diff 和明细。人工审批卡通过 `GetProposal` 读取。
3. [人工确认或驳回](../../services/core-engine/internal/proposal/decision.go)须回传提案 ID、基准版本与摘要。确认时在资源锁内重验权限、版本、摘要和物理结构，重新生成 SQL。DDL、版本、当前快照和成功审计一起提交。已应用提案再次确认返回原版本。锁超时返回 `ABORTED`，语句超时返回 `DEADLINE_EXCEEDED`，断线后先查提案状态。
4. 回退指定当前基准和更早的目标版本，仍须人工确认。配置以新版本发布，保留后加的物理列与业务记录。详见[提交事务](../architecture/system-tables.md)和[集成测试](../../services/core-engine/internal/proposal/integration_test.go)。

### M1-0 传输约定

- Login 返回 access_token 与 UTC 到期时间。用户与空间取自已认证上下文。提交、批准和驳回请求原 workspace_id 的字段编号与名称已保留，旧客户端须重新生成。
- 创建与回退的 Idempotency-Key 映射至 idempotency_key。CreateProposalRequest.proposal_json 只传 UTF-8 提交 JSON。ProposalSummary 中 proposal_json 为服务端明细，diff_json 为 data、view、action 三组变化。每项含 path、kind 和 description。摘要为 64 位小写十六进制 SHA-256，时间使用 UTC。
- 批准或驳回时，路由 ID 与请求体合并后分别按 ApproveProposalInput 或 RejectProposalInput 校验。基准 0 表示新建，不能将缺失的可选 Proto 标量当作 0。回退请求合并路由资源与 baseRevision、targetRevision 再校验。Core 按 RPC 独立检查身份、字段存在性、幂等键、快照和摘要。

### 动态记录接口

[CrudService](../../services/core-engine/internal/crud/server.go) 仅接受 BFF 人工会话。Core 在事务内锁定当前元数据行并重新读取权限，按已发布的 Data 字段和 View 查询配置生成参数化 SQL。停用字段不会进入结果，也不能写入、筛选或排序。记录的 `row_version` 与资源的 `revision` 分别递增。

| RPC | 请求 | 结果 |
| --- | --- | --- |
| ListRecords | `resource`、从 1 开始的 `page`、1–100 的 `page_size`，可选排序和筛选 | `items_json` 为数组，`total` 为同一数据库快照中的匹配总数，越界页返回空数组 |
| CreateRecord | `payload_json` 为 UTF-8 JSON 对象，省略有默认值的字段时使用数据库默认值 | `record_id` 和 `record_json`，初始行版本为 1 |
| UpdateRecord | `record_id`、正整数 `expected_row_version` 和只含待修改字段的非空 `payload_json` | 返回更新后的 ID 和记录，行版本加 1 |
| DeleteRecord | `record_id` 和正整数 `expected_row_version` | `deleted=true`，写入删除时间并递增行版本，唯一键仍占用 |

读写响应仅返回有读权限的字段。仅有写权限时，新增和更新仍返回 ID，记录正文为 `{}`。禁止提交系统列、未知字段和重复 JSON 键。精确小数使用十进制字符串，日期用 `YYYY-MM-DD`，时间点用以 `Z` 结尾的 UTC 时间。JSON 字段接收原生 JSON，最多 64 KiB、32 层。可选字段显式传 `null` 表示清空。

显式 `sort_field` 需可读且列配置为 `sortable`，`sort_dir` 为 `asc` 或 `desc`，省略时升序。未指定字段时采用可读的默认排序，否则按 ID 升序。非主键排序追加 ID 升序。下例是客户资源的 `filters_json`，各项按 AND 合并，最多 20 项，每项必须与视图的字段和操作符匹配。

```json
[
  {"field": "full_name", "operator": "ilike", "value": "李"},
  {"field": "status", "operator": "eq", "value": "lead"}
]
```

`ilike` 匹配字面子串，`%` 和 `_` 不作通配符。`in` 接受 1–100 个值。`gte_lte` 和 `date_range` 使用闭区间 `[下界, 上界]`，允许一端为 `null`。非法参数返回 `INVALID_ARGUMENT`，无写权限返回 `PERMISSION_DENIED`，唯一键冲突返回 `ALREADY_EXISTS`，行版本过旧返回 `ABORTED`，目标不存在或已删除返回 `NOT_FOUND`。冲突后先刷新记录再决定如何修改。

## 4. 接口映射与进度

| Web → BFF | Core 或 Python | 当前状态 |
| --- | --- | --- |
| `POST /api/login`、`GET /api/session`、`POST /api/logout` | Login、VerifyToken，退出由 BFF 清 Cookie | 已接入。每个业务 RPC 由 Core 独立检查身份、空间和权限，见[认证约定](../guides/core-auth.md) |
| `GET /api/resources`、`GET /api/resources/{r}` | ListResources、GetResourceSchemas | 已接入授权目录与当前版本读取 |
| `POST /api/proposals`、`GET /api/proposals/{id}` | CreateProposal、GetProposal | 已接入幂等提交、隔离预演与详情读取。隔离预演失败映射为 422 PREVIEW_FAILED |
| `POST /api/proposals/{id}/approve` 或 `/reject` | ApproveAndApplyProposal、RejectProposal | 已接入互斥决策、审计与确认重放 |
| `POST /api/resources/{r}/rollback-proposals` | CreateRollbackProposal | 已接入。目标版本须早于当前版本，仍须人工批准 |
| `/api/resources/{r}/records` 与 `/{id}` | ListRecords、CreateRecord、UpdateRecord、DeleteRecord | 已接入分页、结构化筛选、行版本检查与软删除，单条详情按需另增 |
| `POST /api/chat` | BFF → Python HTTP SSE，Python → Core gRPC | 补会话读写、受限 Query 和授权目录，验证事件后适配前端流协议 |
| `POST /api/resources/{r}/actions/{id}` | Core 授权，BFF → Python 文件流，Python → Core 分页读 | 补导出授权和行流。M4 再增任务创建、状态、租约与下载授权 |

所有业务调用传播 requestId、截止时间和取消信号。REST 错误体带 code、message、fieldPath、requestId 和 retryable。未认证映射 401，拒绝 403，版本或幂等冲突 409，语义错误 422，限流 429，依赖不可用 503，超时 504。客户端不接收数据库原始错误。

SSE 使用 fetch 读取 `text/event-stream`，事件含 requestId、seq、type、payload。类型限 text_delta、tool_status、query_result、proposal_ready、error、done。结果卡仅接受指标、表格与柱状图数据，proposal_ready 仅传引用。流已开启时用 error 事件表达失败，终止后禁止继续发送。断开取消未完成查询，已提交的提案按 ID 查询，不自动重放写操作。

## 5. 多语言同步

- `pnpm run gen:json-schema` 由 Zod 导出 Draft 7。`pnpm run gen:proto` 按 [Buf 配置](../../contracts/proto/buf.gen.yaml) 生成 Go 和 TS 桩，Python 使用锁定的 grpcio-tools 生成。[Pydantic 适配器](../../services/ai-orchestrator/app/contracts.py)复用共享契约校验三层目录与提案输入，核对资源和版本一致性。
- `pnpm run check:contracts` 在临时目录生成并比较 JSON 和三端产物，不写工作区。CI 对已有 Proto 基线运行 buf breaking。字段扩展保持旧 tag，移除后保留编号和名称。
- [共享用例](../../contracts/fixtures/proposals.json)已覆盖登录、提交、批准、驳回、回退与预览的接受或拒绝结果。Go 和 Python 在 Draft 7 外补充跨字段约束。M1-3 的[快照测试](../../services/core-engine/internal/registry/validate_test.go)以客户样例核对默认值、字段类型及错误路径，覆盖保留前缀、重复字段、无选项枚举、错误排序、跨层引用、未知控件与权限错配。
