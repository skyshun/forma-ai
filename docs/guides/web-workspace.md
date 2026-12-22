# Web 工作区与人工审批

打开 [工作区](http://localhost:3000/) 登录。页面通过同源 `/api` 访问 BFF，使用 Core 返回的授权目录和当前版本。以下操作会修改真实数据，请用独立开发库验收。只查看组件时可打开[本地示例](http://localhost:3000/?preview=1)，它不读取工作区记录。

## 准备环境

1. 按[本地开发指南](./local-development.md)安装冻结依赖并构建共享包，启动数据库、预演库、Redis、Core、BFF 和 Web。原生模式运行 `pnpm run dev:bff` 前按指南加载环境变量，页面来源须与 `BFF_ORIGIN` 完全一致。此流程无需接入模型。
2. 首次在空库按[管理员指南](./core-auth.md)初始化账号。客户示例需要读写手机号，初始化时按指南额外设置 `FORMA_ADMIN_FIELD_KEYS=customers.phone`。默认管理员缺少该敏感字段的权限时，Core 会裁剪字段并隐藏依赖该必填项的新增动作。
3. 登录后通过“刷新目录”重新获取会话、权限和资源版本。没有授权资源时，有建模或审批权限的用户可进入“变更提案”，其他用户看到空目录提示。

## 从草稿到业务页面

1. 选择“变更提案 → 导入草稿”，上传 [data.json](../../examples/schemas/customer/data.json) 或粘贴内容，点击“提交预演”。独立 Data 定义用于新建，导入时将基准和数据版本设为 0。修改已有配置时提交完整 [CreateProposalInput](../protocols/schema-spec.md#3-提交预览与审批)，保留原基准版本。
2. 核对资源、版本、风险、影响、到期时间和计划摘要。展开数据结构、视图或动作中的具体变更，检查 SQL 预览。仅提交预演不会发布资源。建模与审批分开时，把提案 ID 交给审批人，通过“按 ID 查看”读取服务器上的同一份计划。
3. 有审批权限的用户选择“批准并应用”并再次确认，或在“驳回提案”中填写原因。批准时提交该提案的原始版本和摘要。请求超时或冲突后先刷新提案状态，避免重复决策。过期提案无法继续批准。
4. 应用后页面重新获取授权目录并打开已发布资源。新增一条客户记录，编辑“所属公司”，刷新后确认值已保存。筛选、排序和翻页在服务端执行。编辑只发送变化字段，更新与删除携带原始行版本。并发冲突后先重新加载记录，再决定是否修改。
5. 从[客户请求样例](../../examples/demos/customer-core/requests.json)复制 `deprecate` 对象作为完整提案。可以先驳回并核对版本不变，再重新提交并批准。第 2 版中公司字段应从表格、筛选和表单中消失。
6. 在“回退配置”中选择该资源和目标版本 1。提交回退预演并批准，目录更新为第 3 版，原记录的公司值恢复。退出后应回到登录页。

## 实现和检查

验证第二个资源时，导入[订单 Data](../../examples/schemas/order/data.json)，参考[订单渲染说明](../../examples/schemas/order/README.md)检查金额、日期和状态筛选。在独立临时库自动核对真实只读账号时，按[双资源验收指南](../../examples/demos/dual-resource/)运行 `pnpm run test:dual`。

- [会话客户端](../../apps/web/src/api.ts)通过 HttpOnly Cookie 维持会话，写操作附带 CSRF 头。登录失效时返回登录页。被拒绝时清除旧界面，重新加载后以当前权限为准。
- [资源校验](../../apps/web/src/engine/index.ts)检查三层结构、资源、版本、字段引用和授权。未知控件或版本混用时停止渲染。只绑定已启用且权限和位置匹配的内置 CRUD 动作。
- [记录页](../../apps/web/src/engine/ResourcePage.tsx)用 TanStack Table 管理列、排序和分页，[表单](../../apps/web/src/engine/RecordEditor.tsx)用 React Hook Form 处理分组、只读项、默认值和错误。字段值由 Core 最终校验。导出和第三方处理器不在本阶段执行。
- [Web 测试](../../apps/web/test/)使用 jsdom 模拟交互与接口，运行 `pnpm --filter @forma-ai/web test`。真实浏览器联调按上面的步骤单独执行。
