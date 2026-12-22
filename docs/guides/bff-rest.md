# BFF REST 接入与客户验收

从仓库根目录按[本地开发指南](./local-development.md)构建共享包、生成密钥并启动 Core 和 BFF。浏览器通过 Vite 或 Nginx 的同源 `/api` 代理访问 BFF。BFF 使用 `BFF_CORE_GRPC_ADDR` 和 `CORE_BFF_KEY` 调用内网 Core。服务密钥只在这两个进程间共享。

## 会话与写保护

- `BFF_ORIGIN` 设为浏览器页面的完整来源，包括协议和非默认端口，无路径或末尾斜杠。默认 `http://localhost:3000`。更改 Web 端口时同步修改。只允许本机回环地址使用 HTTP，其他来源须为 HTTPS。带 Origin 的请求必须精确匹配，写请求必须带 Origin。
- `POST /api/login` 传 `{email,password}`，返回 `{expiresAt,csrfToken}`。浏览器保存 HttpOnly、SameSite=Strict、随 Core 令牌过期的 Cookie。HTTPS 下使用 Secure 和 `__Host-` 前缀。JWT 不出现在响应正文。
- 刷新页面后 `GET /api/session` 重新验签并获取 `userId`、`workspaceId`、`roles`、`permissions` 和 `csrfToken`。除登录外，所有写请求在 `X-CSRF-Token` 头回传当前会话的值。不要把令牌放进 URL。退出用 `POST /api/logout`，返回 204 并清除浏览器 Cookie。已签发的 JWT 仍受 Core 到期时间和账户状态约束。
- JSON 请求使用 `Content-Type: application/json`，请求体最多 1 MiB、64 层，不接受重复键。客户端无需提交用户、空间、服务密钥或 Authorization。BFF 只从 Cookie 取会话，Core 每次独立检查权限。

## 业务接口

| 请求 | 输入 | 成功响应 |
| --- | --- | --- |
| GET /api/resources | 无 | `{resources}`，仅授权目录 |
| GET /api/resources/{r} | 资源名 | `{resource,revision,data,view,action}` |
| POST /api/proposals | [CreateProposalInput](../protocols/schema-spec.md#3-提交预览与审批) 和 Idempotency-Key 头 | `{proposal}`，含预演 SQL、差异、风险、版本和摘要 |
| GET /api/proposals/{id} | 提案 UUID | `{proposal}` |
| POST /api/proposals/{id}/approve | `{baseRevision,planHash}` | `{result:{resource,newRevision,status}}` |
| POST /api/proposals/{id}/reject | `{baseRevision,planHash,reason}` | `{proposal}` |
| POST /api/resources/{r}/rollback-proposals | `{baseRevision,targetRevision}` 和 Idempotency-Key 头 | `{proposal}`，审批后生成新版本 |
| GET /api/resources/{r}/records | 可选 page、pageSize、sortField、sortDir、filters | `{items,total}` |
| POST /api/resources/{r}/records | `{payload}` | 201，`{recordId,record}` |
| PATCH /api/resources/{r}/records/{id} | `{payload,expectedRowVersion}` | `{recordId,record}` |
| DELETE /api/resources/{r}/records/{id} | `{expectedRowVersion}` | `{deleted:true}` |

提案创建与回退的幂等键由 1–128 个英文字母、数字或 `._:-` 组成。同一操作重试复用原键。确认或驳回使用提案原始版本与摘要，新建时必须显式传 0。记录更新只传变化字段，`expectedRowVersion` 取列表或写入响应的 `row_version`。页码默认 1，每页默认 20、最多 100。将[筛选数组](../protocols/schema-spec.md#动态记录接口)用 `JSON.stringify` 序列化后交给 `URLSearchParams` 编码。

客户端可传 8–64 个英文字母、数字、下划线或短横线组成的 `X-Request-Id`。BFF 补齐或替换无效值，在响应头和 gRPC 元数据中传递。请求总时限 30 秒，断开时取消未完成的 RPC。错误响应为 `{code,message,fieldPath,requestId,retryable}`。401 重新登录，403 检查来源、CSRF 和授权，409 刷新版本，422 检查参数或预演结果。429、503、504 标记可重试。写入结果未知时先查询状态，审批不得自动重放。

## 验证

常规检查无需外部数据库。

```powershell
pnpm --filter @forma-ai/bff typecheck
pnpm --filter @forma-ai/bff test
pnpm --filter @forma-ai/bff build
```

[客户 REST 脚本](../../apps/bff/test/customer-smoke.ts)会建表、写入记录并发布三个版本。仅在独立空库运行，按[管理员指南](./core-auth.md)首次初始化时为演示账户显式设置 `FORMA_ADMIN_FIELD_KEYS=customers.phone`。启动 BFF 后在 PowerShell 7 运行下列命令。脚本默认访问 `http://localhost:3001`，可用 `BFF_URL` 覆盖，`BFF_ORIGIN` 应与服务配置一致。

```powershell
$env:ADMIN_EMAIL = Read-Host '演示管理员邮箱'
$env:ADMIN_PASSWORD = Read-Host '演示管理员密码' -MaskInput
try {
  pnpm --filter @forma-ai/bff test:customer
} finally {
  Remove-Item Env:ADMIN_PASSWORD
}
```

脚本先确认手机号读写权限和空目录，再验证建表、驳回、唯一键及行版本冲突、软删除、字段停用和回退。成功时输出 `Customer REST lifecycle passed`。再次运行需要新的隔离空库。
