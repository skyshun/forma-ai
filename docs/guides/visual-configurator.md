# Web 可视化配置器指南（M4-1）

可视化配置器让具备 `sys:schema:propose` 权限的操作者在资源页直接调整**列表列顺序、列显隐与展示格式**以及**表单控件映射与布局**，保存时自动组装受限 Patch 提交至 Go Core 预演，复用可信审批卡人工确认发布，并支持随时回退到任意早期版本。无需依赖大模型即可独立运行。

## 1. 受限 Patch 协议扩展

在原有 `upsert_view_column`（支持列 `visible`、标题、列宽、排序与格式）基础上，M4-1 在 [proposal-schema.ts](../../packages/schema/src/proposal-schema.ts)、[Go 规划器](../../services/core-engine/internal/proposal/planner.go) 与 [Python 契约/草稿校验](../../services/ai-orchestrator/app/agents/drafts.py) 中扩展两项受限视图操作：

| 操作 (`op`) | 参数 | 服务端不变式 |
| --- | --- | --- |
| `reorder_view_columns` | `fields: string[]`（非空、去重安全标识符） | 必须是当前已发布 `view.columns` 的精确置换（禁止遗漏、新增、重复或系统保留前缀）；`view.columns` 至少保留 1 个 `visible: true` 列 |
| `upsert_form_field` | `field: FormFieldLayout`（`field`、`widget`、`colSpan`、`readonlyOnEdit`、`hiddenInCreate`），可选 `sectionTitle` | 必须引用活跃字段；`widget` 严格按字段数据类型校验白名单；`systemManaged` 字段禁止设为可写或新建可见 |

受限白名单映射与 Go Core [registry/validate.go](../../services/core-engine/internal/registry/validate.go) 保持一致：
- `text`：`input`、`textarea`、`phone_mask`（列格式：`plain`）
- `longtext` / `json`：`textarea`（列格式：`plain`）
- `integer` / `decimal`：`number_input`（列格式：`plain`、`currency`）
- `boolean`：`switch`（列格式：`plain`、`boolean_tag`）
- `enum`：`select`、`badge`（列格式：`plain`、`badge`）
- `date` / `datetime`：`date_picker` / `datetime_picker`（列格式：`plain`、`date` / `datetime`）

## 2. 使用与审批流程

1. 拥有 `sys:schema:propose` 的用户打开任意已发布资源页（例如「客户管理」），点击顶部 **「配置视图」** 进入 [ViewConfigurator](../../apps/web/src/configurator/ViewConfigurator.tsx)（独立懒加载分包）。无 `sys:schema:propose` 的只读用户不显示该入口，直连 `POST /api/proposals` 由 Core 返回 `403`。
2. 在 **「列表列顺序、显隐与展示格式」** 中通过上移/下移调整列序（DOM 顺序与视觉/键盘顺序一致）、勾选/取消勾选「显示列」（拦截隐藏最后一列）并调整列宽、格式与排序开关。
3. 在 **「表单控件映射与布局」** 中按表单分组切换兼容控件（如将 `company` 从单行输入切换为多行文本）、调整 1/2 列跨度及只读/隐藏策略（系统托管字段锁定只读且新建隐藏）。
4. 点击 **「保存并预览审批」**，[patch.ts](../../apps/web/src/configurator/patch.ts) 仅输出最小受限 Patch 并携带幂等键提交 `POST /api/proposals`，进入复用的 [ProposalReview](../../apps/web/src/proposals/ProposalReview.tsx) 展示 Core 生成的三层差异（含 `view.columns` 的 `调整顺序` 与 0 条业务 SQL），人工点击 **「批准并应用 → 确认批准」** 后发布新版本。
5. 当资源版本 `>= 2` 时，可在配置器顶部直接选择历史版本点击 **「生成回退提案」**，经审批后以递增版本号恢复历史列序、显隐与表单控件，同时保留全部业务数据。

## 3. 验证命令

```powershell
# 1. 三端契约、构建、类型检查与全量单测（含 Schema 39/39、Web 24/24）
pnpm run build
pnpm run typecheck
pnpm run test
pnpm run check:contracts

# 2. 无模型全栈浏览器端到端验收（隔离 Docker Compose + Go 集成测试 + 无头 Chrome）
pnpm run test:configurator
```
