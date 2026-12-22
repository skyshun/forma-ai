# Forma Examples Index

本目录统一归档所有可运行的 Schema 样例、端到端演示配置与插件示例。

## 目录结构

- `schemas/` — 标准三层元数据样例（均通过 `@forma-ai/schema` 校验）
  - [customer/](./schemas/customer/) — MVP 基准样例：客户管理表（Data + View + Action，含“导出 Excel”按钮挂载）
- [客户管理 gRPC 验收](./demos/customer-core/) — M1-6 的可执行用例、请求样例和审计断言
- [客户管理验收剧本](./demos/customer-crm-walkthrough.md) — M2–M3 的预期步骤和断言，待运行
- `plugins/` — 官方动作/视图插件最小可运行示例（随 M4 补充）
