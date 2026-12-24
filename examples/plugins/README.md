# Forma 插件示例

- [customer-sync](./customer-sync/)：M4-3 可运行后端 Worker 插件样例，基于 `@forma-ai/plugin-sdk` 声明精确版本清单与配置契约，由 Go Core 隔离进程执行并受 M4-2 字段脱敏、行过滤、超时、停用与审计约束。
- [customer-kanban](./customer-kanban/)：M4-4 可运行自定义视图沙箱插件样例，在独立源 `sandbox="allow-scripts"` iframe 与受限 CSP 中运行，经受限消息通道接收脱敏数据，宿主凭据不可见且插件故障不阻断标准页。
