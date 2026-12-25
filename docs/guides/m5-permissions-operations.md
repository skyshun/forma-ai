# M5 · 后台用户与权限管理升级、回退与人工恢复手册

适用范围：Forma 单租户后台（Core Engine / BFF / AI Orchestrator / Web / PostgreSQL 16 / Redis 7.4）。  
本手册配套 [M5 开发进度表](../m5-user-permissions.md) 与自动化验收脚本 `pnpm run test:permissions`。

---

## 1. 上线与升级标准顺序

严格按以下顺序执行，严禁跳过预检或带风险开放管理写入：

1. **备份并演练恢复**
   - 对目标数据库执行 `pg_dump -Fc` 全量逻辑备份，并在隔离实例验证 `pg_restore`（**不要加 `--no-owner`**，以免剥离 `forma_core` 对 `app_data` 与 `forma_sys` 的表所有权）。
2. **执行迁移前预检 (`preflight-m5`)**
   - 核对存量管理员清单与跨资源通配符（`app:*:<verb>`）角色：
     ```bash
     core-engine preflight-m5
     ```
   - 预检会明确列出当前启用中的旧 `admin` 账号 ID 与通配符角色清单。若存在旧管理员但尚无 `super_admin`，升级脚本将明确要求运维显式指定目标账号 ID，禁止按创建顺序猜测。
3. **暂停授权写入（冻结门禁）**
   - 在 `core-engine` 与 `bff` 环境变量设置：
     ```env
     FORMA_ADMIN_WRITES_DISABLED=1
     ```
   - 冻结期间，所有管理写接口（`POST/PATCH/PUT/DELETE /api/system/*` 及 Core `AdminService` 写 RPC）返回 `503 ADMIN_WRITES_DISABLED`，而只读查询、普通业务 CRUD 与审计读取保持可用。
4. **执行数据库迁移（`0010_m5_user_permissions.sql`）**
   - 迁移为幂等追加：补齐 `sys_users.version`/`updated_at`、`sys_roles.is_reserved`/`is_protected`/`version`/`updated_at`、保留角色防删触发器 `sys_roles_protect_reserved_delete` 与一次性重验令牌表 `sys_reauth_tokens`。
5. **新库初始化或旧库显式升级超级管理员**
   - **新库初始化**：
     ```bash
     printf '%s\n' "$INITIAL_SUPER_ADMIN_PASSWORD" | FORMA_OPERATOR_EMAIL=superadmin@example.com core-engine bootstrap-admin
     ```
     重复执行幂等，不会重置已有账号密码，也不会扩大已有角色权限。
   - **旧库显式升级**：由运维依据步骤 2 预检清单指定唯一已启用的旧管理员 UUID：
     ```bash
     FORMA_SUPER_ADMIN_ID="<designated-admin-uuid>" core-engine upgrade-super-admin
     ```
     仅被指定账号获得 `super_admin` 身份，其余旧 `admin` 保持原权限与模型配置兼容，不自动扩权。
6. **滚动发布服务（保持管理写入冻结）**
   - 依次发布 `core-engine` → `bff` → `ai-orchestrator` → `web`。
7. **上线前必检（A02 / A06 / A07）与放开写入**
   - 确认指定 `super_admin` 可正常登录并查看「系统管理 → 用户管理 / 角色管理」。
   - 确认：最后一名超管防锁死（A02）、AI 仅引导拦截（A06）、AI 委托直调管理 RPC 拒绝（A07）均生效。
   - 移除 `FORMA_ADMIN_WRITES_DISABLED=1`（或设为 `0`）并重载 `core-engine` 与 `bff`，正式开放人工授权写入。

---

## 2. 升级中断与版本回退演练方案（A10）

若升级过程发生异常（迁移中断、权限判定异常或新版本故障）：

1. **立即止血：冻结管理写入**
   - 对 `core-engine` 与 `bff` 设置 `FORMA_ADMIN_WRITES_DISABLED=1` 并重载。
   - **安全红线**：若需回退至不具备特权身份保护或重验校验的旧版本，**必须持续保持管理写入关闭**（在 BFF/网关层拦截 `/api/system/*` 写方法，或保持新写入口下线），严禁带风险放行。
2. **保留审计现场**
   - 导出 `forma_sys.sys_audit_logs` 故障窗口快照用于事后核查，严禁清空或篡改审计表。
3. **恢复数据库备份**
   - 停止写入流量后，用步骤 1 的 `pg_dump -Fc` 归档在原所有权下执行恢复：
     ```bash
     pg_restore --clean --if-exists -U forma_admin -d forma backup.dump
     ```
4. **复核撤权与令牌失效状态**
   - 恢复后若曾存在被停用、改密或降级的账号，务必对其递增 `auth_version`（见第 3 节），确保恢复前已签发的旧 JWT、Session Cookie 与 AI 委托令牌均无法恢复权限。
   - 确认所有受影响账号的旧令牌返回 `401`，且 `super_admin` 可重新登录管理界面。

---

## 3. 人工应急恢复命令（受控离线运维路径）

当全部超级管理员忘记密码或出现异常锁定时，仅允许具备宿主机 / K8s 运维权限的真人在受控终端执行以下离线恢复路径，所有操作与 Web 同等执行防锁死校验并写入审计日志：

1. **检查当前超级管理员与预检状态**
   ```bash
   docker compose exec -T core-engine /core-engine preflight-m5
   ```
2. **启停指定账号（受最后一名超管事务锁保护）**
   ```bash
   # 尝试停用最后一名活跃超管会被事务锁拒绝
   docker compose exec -T -e FORMA_OPERATOR_EMAIL=user@example.com core-engine /core-engine disable-user
   # 恢复被误停用账号
   docker compose exec -T -e FORMA_OPERATOR_EMAIL=user@example.com core-engine /core-engine enable-user
   ```
3. **显式升格备用管理员为超级管理员**
   ```bash
   docker compose exec -T -e FORMA_SUPER_ADMIN_ID="<active-user-uuid>" core-engine /core-engine upgrade-super-admin
   ```
4. **紧急吊销全部旧令牌（递增 `auth_version`）**
   ```sql
   UPDATE forma_sys.sys_users
   SET auth_version = auth_version + 1, version = version + 1, updated_at = now()
   WHERE workspace_id = 'default' AND id = '<target-user-uuid>';
   ```
   执行后，该账号持有的所有浏览器会话与已签发 AI 委托令牌将在下一次 Core 校验时立即失效（返回 `401`）。

---

## 4. 自动化验收与脱敏证据归档

运行完整端到端验收剧本（A01–A10，隔离 Docker Compose + 确定性规则路由 AI）：

```powershell
pnpm run test:permissions
```

- 该命令在完全隔离的临时 Compose 项目中启动真实 PostgreSQL 16、preview-postgres、Redis 7.4、Go Core、BFF、Python AI Orchestrator 与 Web Nginx，并依次实测 **A01 至 A10**。
- 输出脱敏验收摘要（仅包含用例状态、请求 ID、前后计数快照与审计动作摘要，**不包含任何密码、Cookie、JWT 或重验令牌**），验收后将结果登记到 [M5 开发进度表](../m5-user-permissions.md) 验证台账。
- 真实外部大模型的对话体验需另行单独记录，不得替代本脚本的确定性权限越权验收。
