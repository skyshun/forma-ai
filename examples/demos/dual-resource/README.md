# M2-4 双资源验收

本用例从空库启动 Web、BFF、Go Core、主库、预演库和 Redis，关闭 AI 服务和委托。Chrome 分别以管理员和只读用户登录，验证[客户](../../schemas/customer/data.json)和[订单](../../schemas/order/README.md)共用同一个[元数据渲染器](../../../apps/web/src/engine/ResourcePage.tsx)。浏览器通过 Nginx 和 BFF 访问 Core。

## 运行

在仓库根目录准备 [Node、pnpm 和 Docker Compose](../../../docs/guides/local-development.md)，启动 Docker，安装桌面版 Chrome。脚本使用 `playwright-core`，不下载浏览器。使用 Edge 时先设置 `$env:FORMA_BROWSER_CHANNEL = 'msedge'`。

```powershell
pnpm install --frozen-lockfile
pnpm run test:dual
```

需要截图时，运行前设置 `$env:FORMA_DUAL_SCREENSHOTS = '1'`，验收页保存到被 Git 忽略的 `tmp/dual-resource/`。命令正常结束时输出 `Dual-resource verification passed` 和拒绝写入的审计数量。

[环境脚本](../../../scripts/dual-resource.mjs)随机生成项目名、端口、账号密码和服务密钥。它只启动 `web` 的依赖链，不读取日常开发库的连接串。管理员走 Core 的初始化命令，授予演示手机号读写权限。只读账号在临时库内创建，角色只包含 `app:customers:read` 和 `app:orders:read`。脚本退出时清理本次项目的容器、网络、数据卷和本地镜像。强制终止后如需手工清理，请先核对启动日志里的随机项目名。

## 验收断言

| 场景 | 预期结果 |
| --- | --- |
| 无模型发布 | 两次只上传 Data 定义，人工确认后各生成一张表。订单 View 和 Action 与静态样例逐项一致。运行服务中没有 AI，浏览器不调用聊天接口或外部服务 |
| 管理员读写 | 两个资源均通过界面新增、查询、修改、取消删除和确认删除。客户手机号可读。订单默认待付款，可编辑为已付款 |
| 订单约束与筛选 | 重复单号返回 409，负金额返回 422，失败前后记录相同。按付款状态、下单日期上限和金额下限筛选，123.45 命中，123.46 不命中 |
| 同一浏览器切换账号 | 管理员退出后只读用户重新登录，用户 ID 不同。两个资源都能查看，不显示提案和写按钮。客户手机号从数据定义、列、筛选和记录中移除 |
| 服务端授权 | 只读会话携带有效 Cookie、CSRF、Origin 和正确行版本，对每个资源分别提交 POST、PATCH、DELETE。六次均返回 403 和 `PERMISSION_DENIED`，请求 ID 与响应匹配，记录和行版本不变。数据库能查到该账号六条对应的拒绝审计 |

[浏览器用例](../../../scripts/dual-browser.mjs)与常规单测分开运行。`pnpm run test` 包含[双资源组件回归](../../../apps/web/test/dual-resource.test.tsx)，用模拟 BFF 检查资源切换、筛选隔离、撤权后清除旧数据和动作。单测无需 Docker。
