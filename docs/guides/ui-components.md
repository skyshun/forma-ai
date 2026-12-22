# 固定设计组件与客户预览

[共享组件](../../packages/ui/src/index.ts)用于标准管理页面。[独立预览](../../apps/web/src/Preview.tsx)使用本地客户样例，修改仅在当前页面有效，无需启动 BFF、数据库或模型。默认入口连接[真实工作区](./web-workspace.md)。

## 本地预览

安装[开发环境](./local-development.md)后，从仓库根目录运行下列命令。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @forma-ai/ui... build
pnpm run dev:web
```

访问 [localhost:3000/?preview=1](http://localhost:3000/?preview=1)。修改共享组件后重新构建 UI 包。页面使用 Tailwind 4，Web 的 [index.css](../../apps/web/src/index.css) 显式扫描共享组件源码。

- 在客户状态栏切换分组。输入姓名、公司或手机号并按 Enter 查询，重置可清除条件。列头可排序，页脚可翻页。
- 在“正常显示”下拉框切换加载中、空数据和加载失败。点击“重试”恢复列表。窄屏用下拉框筛选客户状态，记录按字段分行展示。
- 新增或编辑客户时，手机号聚焦后可修改，离开后显示掩码。重复手机号会在输入框下提示。删除前默认聚焦取消，按 Esc 放弃，按 Tab 选中确认后再按 Enter 执行。
- “恢复示例”会在确认后还原所有本地记录和筛选条件。

## 组件边界

通过 `@forma-ai/ui` 引入。组件沿用 shadcn/ui 的本地源码组织方式，按钮、输入、表格和徽标由包内统一定义，弹窗由 Radix 管理焦点和键盘交互。图标由固定映射表选取。

| 组件 | 调用约定 |
| --- | --- |
| DataTable | 传入当前页 rows、稳定 rowKey、columns 和可选行操作。排序方向和页码由调用方控制。loading、error、空行分别显示骨架、可重试提示和空态 |
| FilterBar | 受控 values，onChange 更新草稿，onSubmit 和 onReset 由调用方决定何时发起查询 |
| RecordForm、FieldControl | 按 sections 分组，字段通过 field 关联值和错误。开关为布尔值，其他输入为字符串。数字、日期、时区转换由调用方按类型处理 |
| Toolbar | 只展示传入的动作，回调只返回动作 ID。传入前由调用方筛掉无权动作 |
| Badge | 展示纯文本，色调限 default、secondary、success、warning、destructive |
| FormDialog、ConfirmDialog | FormDialog 由外层控制开关。ConfirmDialog 接受触发按钮、标题、说明和确认回调。异步确认时禁用重复点击，失败保留弹窗 |

控件类型取自 [WidgetTypeEnum](../../packages/schema/src/view-schema.ts)，覆盖 input、textarea、number_input、switch、select、badge、date_picker、datetime_picker 和 phone_mask。未知控件、图标和徽标色调会被拒绝。列渲染函数、事件和样式仅由受信任的 React 代码提供。元数据接入时仍须先校验协议，禁止直接展开外部属性。手机号掩码只影响显示，字段授权由 Core 执行。

## 定向检查

```powershell
pnpm --filter @forma-ai/ui typecheck
pnpm --filter @forma-ai/ui test
pnpm --filter @forma-ai/web build
```

[交互测试](../../packages/ui/test/ui.test.tsx)使用 jsdom 和 Testing Library。测试覆盖列表状态、分页排序、筛选提交和重置、字段错误、只读与禁用、白名单、键盘操作和异步确认。
