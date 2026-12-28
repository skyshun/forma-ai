# Forma 文档索引

| 想了解的内容 | 入口 |
| --- | --- |
| 产品目标和约束 | [原始规格书](../ai_admin_architecture_spec.md) |
| 本次审查依据、风险和建议范围变化 | [架构复核](./architecture/review.md) |
| 接下来做什么、前置依赖与验收证据 | [路线图](./roadmap.md) |
| 服务拓扑与已定稿 ADR（001–010） | [架构决策](./architecture/decisions.md) |
| 系统表、增量迁移、审批事务与回退 | [数据设计](./architecture/system-tables.md) |
| 元数据字段、示例、接口和契约同步 | [协议规范](./protocols/schema-spec.md) |
| 本地依赖、启动方式和验证范围 | [联调指南](./guides/local-development.md) |
| 管理员初始化、权限码与 gRPC 身份 | [Core 认证](./guides/core-auth.md) |
| 浏览器会话、REST 请求与客户联调 | [BFF REST 指南](./guides/bff-rest.md) |
| 固定设计组件、交互测试与本地客户预览 | [UI 组件指南](./guides/ui-components.md) |
| 登录工作区、导入草稿、人工审批与版本回退 | [Web 工作区指南](./guides/web-workspace.md) |
| 管理 OpenAI 与 Gemini 配置、切换默认模型和验证连接 | [模型配置指南](./guides/model-settings.md) |
| 从变更意图生成 Data 或 Patch 并送交 Core 预演 | [结构化生成与复验](./guides/generation.md) |
| 单表只读统计、受限查询编译与图表对账 | [只读智能问答（ChatBI）与复验](./guides/chatbi.md) |
| 固化导出动作、受限委托流式拉取与同步 XLSX 导出 | [同步 XLSX 导出与复验](./guides/sync-export.md) |
| Web / BFF Copilot SSE 对话、内联审批与断流恢复 | [Copilot 对话面板与复验](./guides/copilot.md) |
| Web 可视化视图配置器（列顺序、显隐、控件映射与回退） | [可视化配置器指南与复验](./guides/visual-configurator.md) |
| Go 字段读写、脱敏、行过滤、插件边界与双人审批 | [字段、行策略与双人审批指南](./guides/policies-and-approval.md) |
| 后端插件 SDK、隔离 Worker、Webhook 出站限制与样例 | [后端插件开发与治理指南](./guides/backend-plugins.md) · [customer-sync 可运行样例](../examples/plugins/customer-sync/) |
| Web 自定义视图独立源沙箱、CSP、受限通道与看板样例 | [自定义视图沙箱指南](./guides/view-sandbox.md) · [customer-kanban 可运行样例](../examples/plugins/customer-kanban/) |
| Go / Python 异步 XLSX 导出、Outbox、容错与模板白名单 | [异步导出指南与复验](./guides/async-export.md) |
| Kubernetes Helm 生产部署、迁移回退、备份恢复、密钥轮换与降级 SOP | [生产部署与运维演练指南](./guides/production-deployment.md) · [Helm Chart](../deploy/helm/forma/) |
| 后端 Worker 与前端自定义视图沙箱插件统一开发手册 | [插件开发指南](./guides/plugin-development.md) |
| M5 后台用户与权限管理进度表及冻结契约 | [M5 开发进度表](./m5-user-permissions.md) · [M5-01 盘点与冻结契约](./architecture/m5-permissions-spec.md) |
| M6 AI 助手历史会话、上下文隔离、权限复核与验收 | [M6 开发进度表](./m6-copilot-sessions.md) |
| M7 Go 大模型网关、Python 对照压测、灰度与回退 | [M7 开发进度表](./m7-model-gateway.md) · [A/B/C 对照报告](../examples/demos/m7-baseline/m7-09-abc-decision-report.md) · [G12 发布决策书](../examples/demos/m7-baseline/m7-10-g12-release-decision.md) |
| M7 业务复测发现、发布阻断与改进建议 | [整改清单与复验标准](./m7-remediation.md) |
| 客户管理三层快照与验收路径 | [静态样例](../examples/schemas/customer/) · [Go 集成验收与接口示例](../examples/demos/customer-core/) · [动态演示剧本](../examples/demos/customer-crm-walkthrough.md) · [M3-6 完整 MVP 验收报告与操作手册](../examples/demos/mvp-acceptance/) |
| 订单管理与只读权限验收 | [订单三层样例和渲染说明](../examples/schemas/order/) · [双资源浏览器验收](../examples/demos/dual-resource/) |

设计、协议和指南归档在 `docs/`。样例、演示和插件示例归档在 `examples/`。以路线图记录实施状态，目标设计不代表功能已上线。
