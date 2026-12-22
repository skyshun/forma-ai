# Forma

Forma 是一个 AI 原生、元数据驱动的管理后台项目。目标是让管理员通过对话提出变更，人工审批后由引擎生成标准页面。即时问答留在对话中，高频操作可以保存为页面按钮。

**M2-4 双资源验收已在本地通过，下一项为 M3-1 会话、目录与路由。** [客户](./examples/schemas/customer/)和[订单](./examples/schemas/order/)共用元数据渲染器。运行 `pnpm run test:dual` 可在隔离环境中复验[无模型启动、双资源操作、只读权限与审计](./examples/demos/dual-resource/)。

登录 [Web 工作区](./docs/guides/web-workspace.md)后可导入 Data 草稿，查看三层变化、SQL、风险和版本，批准或驳回提案。发布后菜单、表格、筛选、表单和动作按授权与版本更新。无需后端也可以打开[本地组件示例](./docs/guides/ui-components.md)。

Web 通过 [BFF REST 接口](./docs/guides/bff-rest.md)访问 Go Core，由 Core 负责[身份、权限与审计](./docs/guides/core-auth.md)及[元数据和事务执行](./docs/protocols/schema-spec.md)。[客户管理样例](./examples/demos/customer-core/)已通过 gRPC、REST 和浏览器联调，覆盖建表、记录读写、字段停用与恢复，无需接入大模型。ChatBI 和导出待接入。

## 从这里开始

- [实施路线图与验证台账](./docs/roadmap.md) · [架构复核记录](./docs/architecture/review.md)
- [本地开发与检查命令](./docs/guides/local-development.md) · [双资源验收指南](./examples/demos/dual-resource/)
- [架构图与决策](./docs/architecture/decisions.md) · [系统表](./docs/architecture/system-tables.md) · [三层协议](./docs/protocols/schema-spec.md)
- [完整文档目录](./docs/README.md) · [原始架构规格书](./ai_admin_architecture_spec.md)

## 仓库分工

`apps/web` 负责 React 渲染，`apps/bff` 负责 Node API 与流式交互，`services/core-engine` 承担 Go 权限、元数据和事务执行，`services/ai-orchestrator` 承担 Python 编排与数据处理。共享包使用 `@forma-ai/*`，跨语言接口归档于 `contracts/`。
