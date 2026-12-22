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
| 客户管理三层快照与验收路径 | [静态样例](../examples/schemas/customer/) · [Go 集成验收与接口示例](../examples/demos/customer-core/) · [动态演示剧本](../examples/demos/customer-crm-walkthrough.md) |
| 订单管理与只读权限验收 | [订单三层样例和渲染说明](../examples/schemas/order/) · [双资源浏览器验收](../examples/demos/dual-resource/) |

设计、协议和指南归档在 `docs/`。样例、演示和插件示例归档在 `examples/`。以路线图记录实施状态，目标设计不代表功能已上线。
