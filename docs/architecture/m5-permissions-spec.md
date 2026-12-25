# M5-01 · 后台用户与权限管理：现状盘点、角色矩阵与接口契约（冻结版）

编制日期：2026-12-24 ｜ 对应任务：[M5 开发进度表 · M5-01](../m5-user-permissions.md) ｜ 状态：契约已冻结

> 本文档严格落实 [M5 开发进度表](../m5-user-permissions.md) 的三条长期规则：
> 1. 所有菜单、模块、页面、按钮、插件与数据操作均须附带 **AI 能力声明**，未声明禁止 AI 调用；
> 2. **AI 永远不能直接或间接更改管理员权限（尤其是 `super_admin`）**；
> 3. 账号与授权写入只允许有权的真人在可信管理界面完成，AI 仅可解释或引导。

---

## 1. 现状盘点（`admin` 硬编码、通配符、CLI 与 AI 委托）

### 1.1 `admin` 角色硬编码清单

| 位置 | 当前逻辑 | M5 改造策略 |
| --- | --- | --- |
| `services/core-engine/internal/gateway/policy.go:78` | `MayAccessModel` 硬编码 `slices.Contains(p.Roles, "admin")` | 改为权限码 `sys:model:manage` 判定（兼容保留旧版 `admin` 与 `super_admin` 拥有该权限，M5-02/03 落地） |
| `services/core-engine/internal/gateway/policy.go:197` | `IssueDelegationRequest(scope="model_test")` 硬编码 `slices.Contains(p.Roles, "admin")` | 同上，改为校验 `sys:model:manage` |
| `services/core-engine/internal/gateway/store.go:77,89` | `Bootstrap` 仅创建 `code='admin'` 单角色，拒绝已有用户或 `admin` 角色的库 | M5-02：空库初始化首名 `super_admin`（同时写入保留预设角色）；旧库由显式运维命令按管理员 ID 升级 |
| `apps/web/src/App.tsx:67,100,124` | `const isAdmin = session.roles.includes('admin')` 控制「模型配置」菜单与顶部身份标签 | M5-05/06/07：改为基于服务端返回的权限码（`sys:model:manage`、`sys:user:read`、`sys:role:read`、`sys:audit:read`）动态显示系统菜单 |

### 1.2 通配符权限盘点

| 位置 | 当前行为 | 风险与 M5 处置 |
| --- | --- | --- |
| `services/core-engine/internal/gateway/policy.go:23` | `adminPermissions` 含 `app:*:read`、`app:*:create`、`app:*:update`、`app:*:delete`、`app:*:export` | 仅保留用于历史 `admin` 与显式升级后的 `super_admin` 兼容；**禁止分配给任何普通角色或自定义角色** |
| `services/core-engine/internal/gateway/policy.go:100,148` | `validGrant` 接受 `app:*:<verb>`，`Allows` 用 `app:*:<verb>` 放行任意具体资源 | 普通角色写接口（`CreateRole`/`UpdateRole`）拒绝通配符；升级预检报告逐条列出含 `app:*:` 的存量角色及实际覆盖范围 |
| `services/core-engine/internal/gateway/fine_policy.go:175,194` | 行策略分组按 `app:*:<verb>` 归类角色 | 保持兼容，但新发布的资源不会自动授予普通角色，仅受显式权限项控制 |

### 1.3 CLI 运维入口盘点

| 命令（`services/core-engine/cmd/server/main.go:89-119`） | 当前缺口 | M5-02 改造目标 |
| --- | --- | --- |
| `bootstrap-admin` | 创建旧版 `admin` 而非 `super_admin` | 新库初始化为首名启用 `super_admin` 并落全套预设角色；重复执行幂等拒绝且不改密码 |
| `disable-user` / `enable-user` | 无「至少保留一名启用且可登录 `super_admin`」防锁死检查 | 与 Web 共用同一事务级串行锁（`pg_advisory_xact_lock`），禁止停用最后一名活跃 `super_admin` |
| （缺失）旧库升级与预检命令 | 无法在含多名旧 `admin` 的库上安全升级 | M5-02 新增 `preflight-m5`（只读输出预检报告）与 `upgrade-super-admin`（必须显式指定 `--user-id`，禁止按创建时间猜测） |

### 1.4 AI 委托（Delegation Scope）盘点与冻结边界

当前 [policy.go:48](../../services/core-engine/internal/gateway/policy.go#L48) 仅允许 7 种短时 AI 委托：
`catalog`、`propose`、`route`、`model_test`、`generate`、`query`、`export`。

**M5 冻结红线**：
- **严禁**新增任何面向用户、角色、权限、审计、策略写入的 AI 委托 scope；
- 上述 7 种既有委托调用 `AdminService` 任何 RPC 均在 Go Core 拦截层**无条件拒绝（`PERMISSION_DENIED`）**，即使委托签发人为 `super_admin` 亦然；
- `query` 委托在 M5-04 起额外受 `app:<resource>:ai_query`（与 `app:<resource>:read` 取交集）约束，支持「页面可读、AI 查询关闭」。

---

## 2. 冻结角色矩阵与新旧角色映射

### 2.1 角色分类与默认权限矩阵

| 角色代码 | 分类 | 可编辑/可删除 | 默认权限集合 | 明确限制 |
| --- | --- | --- | --- | --- |
| `super_admin` | 平台保留身份 | 否 / 否 | `sys:super_admin:manage`、`sys:model:manage`、`sys:user:read`、`sys:user:write`、`sys:user:assign_role`、`sys:user:reset_password`、`sys:role:read`、`sys:role:write`、`sys:policy:manage`、`sys:audit:read`、`sys:schema:propose`、`sys:schema:approve`、`app:*:read/create/update/delete/export/ai_query` | 仅已有 `super_admin` 经独立重验接口变更成员；敏感字段 `field:*` 仍需显式授权；至少保留 1 名活跃账号 |
| `admin` | 既有兼容身份 | 仅兼容迁移，禁复制为超管 | 保留原有 `sys:schema:propose`、`sys:schema:approve`、`sys:model:manage` 及既有 `app:*:*` / `field:*` | **绝不自动升为 `super_admin`**；未经显式授予 `sys:user:*`/`sys:role:*` 不得管理用户与角色 |
| `app_admin` | 预设业务管理角色 | 可按资源裁剪，禁加平台管理权 | `sys:schema:propose` + 指定资源的 `app:<r>:read/create/update/delete/export/ai_query` | 默认无 `sys:schema:approve`、`sys:user:*`、`sys:role:*`、`sys:model:manage` 与 `app:*:` |
| `approver` | 预设审批角色 | 可裁剪 | `sys:schema:approve` + 指定资源只读 | 遵守双人审批；无法批准任何账号/授权变更 |
| `operator` | 预设业务办理角色 | 可裁剪 | 指定资源的 `app:<r>:read/create/update`（删除/导出/AI 查询按需授予） | 无建模、审批或平台管理权限 |
| `viewer` | 预设只读角色 | 可裁剪 | 指定资源的 `app:<r>:read`（`ai_query`、`export` 需显式授予） | 禁止一切写入与管理操作 |

### 2.2 新旧角色升级映射

| 存量状态 | 升级后状态 | 兼容与安全保证 |
| --- | --- | --- |
| 全新空库 | 执行初始化后生成 `super_admin` + 4 个预设角色（`app_admin`、`approver`、`operator`、`viewer`） | 首名账号直接绑定 `super_admin`，可登录使用全部系统管理菜单与模型配置 |
| 已有 1 名或多名旧 `admin` 账号 | 运维必须显式指定 1 名已启用管理员 UUID 授予 `super_admin`；未指定时**拒绝升级** | 其余旧 `admin` 保留 `admin` 角色（补齐 `sys:model:manage` 保持模型配置兼容），不自动扩权为 `super_admin` |
| 已有自定义角色（含 `reader`/`sales` 等） | 保持原权限不变；若含 `app:<r>:read`，升级报告提示是否显式补充 `app:<r>:ai_query` | 不静默扩权、不重置任何密码、不破坏既有 `auth_version` 撤权机制 |

---

## 3. 迁移预检报告样例（JSON Schema 契约）

对应契约：[migration-preflight-report.json](../../contracts/json-schema/migration-preflight-report.json)（Schema 见 `packages/schema/src/admin-schema.ts`）。

```json
{
  "schemaVersion": "1.0",
  "workspaceId": "default",
  "checkedAt": "2026-12-24T07:00:00Z",
  "status": "blocked",
  "mode": "legacy_upgrade",
  "designatedSuperAdminId": null,
  "activeSuperAdminCount": 0,
  "legacyAdmins": [
    {
      "userId": "11111111-1111-4111-8111-111111111111",
      "email": "admin@example.test",
      "status": "active",
      "roles": ["admin"]
    },
    {
      "userId": "22222222-2222-4222-8222-222222222222",
      "email": "ops@example.test",
      "status": "active",
      "roles": ["admin"]
    }
  ],
  "wildcardRoles": [
    {
      "roleId": "33333333-3333-4333-8333-333333333333",
      "code": "admin",
      "wildcardPermissions": [
        "app:*:read",
        "app:*:create",
        "app:*:update",
        "app:*:delete",
        "app:*:export"
      ],
      "coveredResources": ["customers", "orders"],
      "memberCount": 2
    }
  ],
  "blockingReasons": [
    "MULTIPLE_LEGACY_ADMINS_WITHOUT_DESIGNATION: 检测到 2 名存量启用管理员，禁止按创建时间猜测，请通过 --super-admin-id 显式指定。"
  ],
  "remediationSteps": [
    "核对 legacyAdmins 列表并选定 1 名活跃管理员 UUID。",
    "执行 core-engine upgrade-super-admin --super-admin-id <UUID> 完成受控升级。"
  ]
}
```

---

## 4. 冻结权限码白名单

| 分类 | 权限码格式 / 枚举 | 允许授予普通/自定义角色 | 允许 AI 委托使用 |
| --- | --- | --- | --- |
| 超级管理员独占 | `sys:super_admin:manage` | **禁止**（仅 `super_admin` 保留角色持有） | **禁止** |
| 平台管理权限 | `sys:user:read`、`sys:user:write`、`sys:user:assign_role`、`sys:user:reset_password`、`sys:role:read`、`sys:role:write`、`sys:policy:manage`、`sys:audit:read`、`sys:model:manage` | 仅可由 `super_admin` 按需显式授予受信任管理角色（不含 `sys:super_admin:manage`）；普通管理员不可转授自身未持有或受保护权限 | **禁止**（所有 `AdminService` 均只接受真人 BFF 会话） |
| 建模与审批权限 | `sys:schema:propose`、`sys:schema:approve` | 允许（`sys:schema:approve` 仅真人可执行） | 仅 `sys:schema:propose` 允许 `propose`/`generate` 委托；`approve` **禁止** |
| 动态资源动作权限 | `app:<resource>:read`、`create`、`update`、`delete`、`export`、`ai_query` | 允许（明确到具体 `<resource>`，禁止 `app:*:` 通配符） | 仅 `read`+`ai_query`（`query` 委托）、`export`（绑定 `export` 委托） |
| 存量兼容通配符 | `app:*:read/create/update/delete/export/ai_query` | **禁止新增授予普通角色**（仅历史 `admin`/`super_admin` 兼容读取） | 同上，且不能推导任何 `sys:*` 管理权限 |
| 字段敏感权限 | `field:<key>:read`、`field:<key>:write` | 允许（显式授予，默认拒绝） | 仅 `:read` 在获授权的 `query`/`export` 委托内生效 |

---

## 5. AI 能力声明契约（第 3 节统一规范）

契约定义于 `packages/schema/src/admin-schema.ts` → [ai-capability-declaration.json](../../contracts/json-schema/ai-capability-declaration.json)，并同步到 Python `app/contracts.py`。

强制不变式：
1. `aiMode` 仅允许 `forbidden`、`guide_only`、`read_query`、`controlled_export`、`business_proposal`；
2. 任何 `category == "system_admin"` 或 `requiredPermissions` 含 `sys:user:*` / `sys:role:*` / `sys:super_admin:*` / `sys:policy:*` / `sys:audit:*` / `sys:model:*` 的能力，**强制要求 `aiMode` 只能为 `forbidden` 或 `guide_only`，且 `delegationScope` 必须为空字符串 `""`**（否则三端契约校验直接拒绝！）；
3. 业务资源只读查询能力必须同时声明 `app:<resource>:read` 与 `app:<resource>:ai_query` 和 `delegationScope: "query"`。

### 固定平台菜单冻结声明

| `capabilityId` | 所属菜单 | `aiMode` | `requiredPermissions` | `delegationScope` | 拒绝与引导行为 |
| --- | --- | --- | --- | --- | --- |
| `system.users` | 系统管理 → 用户管理 | `guide_only` | `["sys:user:read"]` | `""` | AI 仅说明前往「系统管理 → 用户管理」人工操作，拒绝任何写调用与凭据重置 |
| `system.roles` | 系统管理 → 角色管理 | `guide_only` | `["sys:role:read"]` | `""` | AI 仅说明前往「系统管理 → 角色管理」人工配置，严禁修改管理员或保留角色 |
| `system.audit_logs` | 系统管理 → 审计日志 | `guide_only` | `["sys:audit:read"]` | `""` | AI 仅引导管理员在审计页面检索，不读取全量审计明细进入模型上下文 |
| `system.models` | 系统管理 → 模型配置 | `guide_only` | `["sys:model:manage"]` | `""` | AI 仅引导前往「系统管理 → 模型配置」，绝不接触 API Key 明文或修改配置 |
| `app.suppliers.query`（示例） | 业务模块 → 供应商管理 | `read_query` | `["app:suppliers:read", "app:suppliers:ai_query"]` | `"query"` | 缺任一权限即拒，不泄露字段或行数据；受实时行策略与脱敏约束 |

---

## 6. 管理 RPC 与 REST 契约及接口拒绝矩阵

### 6.1 独立 gRPC 服务 `AdminService`（[core.proto](../../contracts/proto/forma/v1/core.proto)）与 BFF REST 映射

| gRPC 方法（`forma.v1.AdminService`） | BFF REST 路由 | 必需权限 / 身份 | 安全约束 |
| --- | --- | --- | --- |
| `ListUsers` | `GET /api/system/users` | `sys:user:read` | 真人 BFF 会话；不返回 `password_hash` |
| `CreateUser` | `POST /api/system/users` | `sys:user:write` | 仅可赋普通非保留角色（若带角色另需 `sys:user:assign_role`），密码 12–72 字节 |
| `UpdateUserProfile` | `PATCH /api/system/users/:id` | `sys:user:write` | 严格仅改 `displayName` + `expectedVersion`；**禁止携带 `roles`/`permissions`/`status`/`password`** |
| `SetUserStatus` | `POST /api/system/users/:id/status` | `sys:user:write` | 目标为受保护管理员需 `super_admin` + 重验；串行锁保护最后 1 名活跃 `super_admin` |
| `ResetUserPassword` | `POST /api/system/users/:id/reset-password` | `sys:user:reset_password` | 目标为受保护管理员需 `super_admin` + 重验；强制递增 `auth_version` 使旧会话立即失效 |
| `AssignUserRoles` | `PUT /api/system/users/:id/roles` | `sys:user:assign_role` | **禁止增删 `super_admin` 或平台保留角色**；禁止修改自身角色；禁止越权转授 |
| `ChangePrivilegedRole` | `POST /api/system/users/:id/privileged-roles` | **仅 `super_admin`（`sys:super_admin:manage`）** | 独立端点；强制 `reauthToken` + `expectedVersion` + 禁止修改自身 + 防最后一人锁死 |
| `VerifyReauth` | `POST /api/system/reauth` | 真人 BFF 会话 + 管理权限 | 校验操作者当前密码，签发绑定 `(actor, action, targetId, expectedVersion)` 的一次性短时确认令牌 |
| `ListRoles` | `GET /api/system/roles` | `sys:role:read` | 返回角色、成员数、是否保留角色及版本 |
| `CreateRole` / `UpdateRole` / `DeleteRole` | `POST/PATCH/DELETE /api/system/roles[/:id]` | `sys:role:write` | 禁止编辑/删除保留角色；禁止授予 `sys:super_admin:manage` 或 `app:*:` 通配符；版本乐观锁 |
| `GetPermissionCatalog` | `GET /api/system/permissions` | `sys:role:read` 或 `sys:user:read` | 返回固定平台权限项、动态已发布资源权限树及 AI 能力声明 |
| `ListAuditLogs` | `GET /api/system/audit-logs` | `sys:audit:read` | 只读分页检索（时间、操作者、角色、动作、结果、请求 ID），不泄露凭据 |

### 6.2 接口拒绝矩阵（M5-01 契约测试与 M5-08 端到端必验）

| 场景 | 调用方身份 | 目标操作 | 期望状态码 | 必须观察到的结果 |
| --- | --- | --- | --- | --- |
| 未登录 / 无效会话 | 匿名或过期 JWT | 任意 `/api/system/*` 或 `AdminService` | `401` / `Unauthenticated` | 零写入、不泄露用户/角色信息 |
| 普通只读/业务用户 | `viewer` / `operator`（真人） | 任意 `/api/system/*` | `403` / `PermissionDenied` | 拒绝审计落库 |
| 普通管理员触碰受保护身份 | 持 `sys:user:write` 的普通管理员 A | 停用/重置 `super_admin`、或调用 `ChangePrivilegedRole` | `403` / `PermissionDenied` | 整笔拒绝，目标状态与 `auth_version` 不变 |
| 自行提权 / 改自身授权 | 任意管理员（含 `super_admin`） | 对 `targetUserId == self` 调用 `AssignUserRoles` / `ChangePrivilegedRole` / `SetUserStatus(disabled)` | `403` / `PermissionDenied` | 拒绝修改自身授权或停用自己 |
| 越权转授 / 复制保留角色 | 持 `sys:role:write` 的普通管理员 | 创建含 `sys:super_admin:manage` 或 `app:*:read` 的角色，或编辑 `super_admin` | `403` / `InvalidArgument` | 整笔拒绝，零部分写入 |
| 普通资料更新偷渡特权字段 | 持 `sys:user:write` 的管理员 | `PATCH /api/system/users/:id` 携带 `roles` / `status` / `permissions` / `password` | `422` / `InvalidArgument` | 契约严格模式直接拦截 |
| 任意 AI 委托调用管理接口 | `service=ai`，任一 scope（`catalog`/`route`/`propose`/`generate`/`query`/`export`/`model_test`），**即使发起人为 `super_admin`** | 任意 `AdminService` RPC 或请求签发 `admin`/`user_manage` 委托 | `403` / `PermissionDenied` | Core 拦截器无条件拒绝并记录拒绝审计 |
| 版本冲突（旧页面覆盖） | 有权管理员 | 携带过期 `expectedVersion` 保存用户或角色 | `409` / `Aborted` | 拒绝覆盖新值，提示刷新 |
| 移除/停用最后一名超管 | 最后 1 名活跃 `super_admin` 或 CLI | 降级/停用最后一名可登录 `super_admin`（含双人并发） | `412` / `FailedPrecondition` | 事务串行锁保证至少保留 1 名活跃 `super_admin` |
