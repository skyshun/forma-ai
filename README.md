# Forma

Forma 是一个 AI 原生、元数据驱动的管理后台项目。目标是让管理员通过对话提出变更，人工审批后由引擎生成标准页面。即时问答留在对话中，高频操作可以保存为页面按钮。

**M4 全部阶段任务（M4-1 至 M4-6）已完成并通过自动化发布验收。** [M4-5 生产部署与发布验收](./docs/guides/production-deployment.md)交付 Kubernetes [Helm Chart](./deploy/helm/forma/)（`pre-install/pre-upgrade` 迁移 Hook、最小凭据隔离、PDB、NetworkPolicy、关闭 SSE 缓冲的 Ingress 与 Prometheus 告警规则）及一键运维演练脚本（`pnpm run check:helm` / `pnpm run test:release`），实测通过迁移幂等、元数据回退、`pg_dump`/`pg_restore` 灾备恢复、JWT/服务密钥轮换、PG 探针告警与 Redis/AI 故障优雅降级，并归档[统一插件开发指南](./docs/guides/plugin-development.md)。

[异步导出（M4-6）](./docs/guides/async-export.md)（`0009_async_export.sql`、Outbox、容错恢复与零公式白名单模板）、[Web 自定义视图沙箱（M4-4）](./docs/guides/view-sandbox.md)（`pnpm run test:sandbox`，含 [`examples/plugins/customer-kanban/`](./examples/plugins/customer-kanban/)）、[后端插件（M4-3）](./docs/guides/backend-plugins.md)、[字段/行策略与双人审批（M4-2）](./docs/guides/policies-and-approval.md)与[Web 可视化配置器（M4-1）](./docs/guides/visual-configurator.md)均已完成并通过自动化验收（`pnpm run test:policies` / `pnpm run test:configurator`）。

[M3-6 完整 MVP 验收报告与操作手册](./examples/demos/mvp-acceptance/) 已归档固定模型响应回归（`pnpm run test:mvp`，含 Go 全包并发/锁超时/回滚测试、7 步客户管理剧本、SSE 断流恢复、0/5000/5001 XLSX 导出边界、公式样式字面量与 Redis 停机降级）及真实模型试跑记录（`pnpm run eval:mvp`）。

在工作区侧边栏打开「AI 助手」，经 [Nginx + BFF SSE 流](./docs/guides/copilot.md)查看工具状态、只读统计卡片（表格/指标/柱状图）与复用的 M2 可信审批卡，支持断流查结果、取消释放上游资源与重连不重复提交。运行 `pnpm run test:copilot` 可单独复验 Copilot 面板。

[固化导出动作、受限委托流式拉取与同步 XLSX](./docs/guides/sync-export.md)贯通 BFF、Go Core（`forma_readonly`）与 Python Worker，上限 5000 行禁止截断。运行 `pnpm run test:export` 可复验。

[受限单表只读查询与展示卡片](./docs/guides/chatbi.md)经 Go Core 校验编译并在独立 `forma_readonly` 连接池只读事务中执行（上限 5 秒、500 行）。运行 `pnpm run test:chatbi` 可用固定数据与确定性模型响应复验柱状图、指标卡、表格对账、语义修复与权限立即终止。

[新建 Data 与修改 Patch](./docs/guides/generation.md)均通过 Core 隔离预演，仅在临时测试库生成待审批提案。运行 `pnpm run test:generation` 可用固定模型响应复验。

管理员可在「系统管理 → 模型配置」接入 [OpenAI、Gemini 或其他兼容接口](./docs/guides/model-settings.md)。运行 `pnpm run test:models` 可复验连接、模型切换、重启持久化和路由。另见 [Gemini 路由实测与补测记录](./examples/demos/ai-routing/gemini-20261223.md)。

[客户](./examples/schemas/customer/)和[订单](./examples/schemas/order/)共用元数据渲染器。运行 `pnpm run test:dual` 可在隔离环境中复验[无模型启动、双资源操作、只读权限与审计](./examples/demos/dual-resource/)。

登录 [Web 工作区](./docs/guides/web-workspace.md)后可导入 Data 草稿，查看三层变化、SQL、风险和版本，批准或驳回提案。发布后菜单、表格、筛选、表单和动作按授权与版本更新。无需后端也可以打开[本地组件示例](./docs/guides/ui-components.md)。

Web 通过 [BFF REST 与 SSE 接口](./docs/guides/bff-rest.md)访问 Go Core 与 Python AI 编排，由 Core 负责[身份、权限与审计](./docs/guides/core-auth.md)及[元数据和事务执行](./docs/protocols/schema-spec.md)。[客户管理样例](./examples/demos/customer-core/)已通过 gRPC、REST 和浏览器联调，覆盖建表、记录读写、字段停用与恢复，无需接入大模型。完整 MVP 验收记录见[客户管理验收剧本](./examples/demos/customer-crm-walkthrough.md)与[M3-6 验收报告](./examples/demos/mvp-acceptance/)。

## 从这里开始

- [实施路线图与验证台账](./docs/roadmap.md) · [架构复核记录](./docs/architecture/review.md)
- [启动管理后台与本地调试（Windows）](./docs/guides/local-debug.md) · [本地开发与检查命令](./docs/guides/local-development.md) · [双资源验收指南](./examples/demos/dual-resource/)
- [架构图与决策](./docs/architecture/decisions.md) · [系统表](./docs/architecture/system-tables.md) · [三层协议](./docs/protocols/schema-spec.md)
- [完整文档目录](./docs/README.md) · [原始架构规格书](./ai_admin_architecture_spec.md)

## 仓库分工

`apps/web` 负责 React 渲染，`apps/bff` 负责 Node API 与流式交互，`services/core-engine` 承担 Go 权限、元数据和事务执行，`services/ai-orchestrator` 承担 Python 编排与数据处理。共享包使用 `@forma-ai/*`，跨语言接口归档于 `contracts/`。
