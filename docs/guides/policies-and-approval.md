# 字段、行策略与双人审批指南（M4-2）

M4-2 在 Go Core 中新增细粒度字段读写与脱敏策略、参数化行过滤策略以及工作区级双人审批，所有执行入口（Registry 裁剪、CRUD、ChatBI 只读问答、同步导出与 M4-3 插件授权边界）共用 [gateway 统一策略引擎](../../services/core-engine/internal/gateway/fine_policy.go)。

## 1. 系统表与迁移（0007）

[0007_policies.sql](../../services/core-engine/migrations/0007_policies.sql) 新增三张由 `forma_core` 读写、`forma_readonly` 与 `PUBLIC` 零权限的系统表：

| 系统表 | 关键列 | 作用 |
| --- | --- | --- |
| `forma_sys.sys_field_policies` | `(workspace_id, role_id, resource, field_name)` 唯一，`can_read`、`can_write`、`mask_strategy` | 覆盖或细化角色对字段的读写及脱敏策略（`none` / `phone` / `email` / `last4` / `full`） |
| `forma_sys.sys_row_policies` | `(workspace_id, role_id, resource, field_name)`，`operator`（`eq`/`neq`/`in`），`values_json` | 按角色限制可见及可操作记录范围，支持 `$current_user_id`、`$current_workspace_id` 动态占位符 |
| `forma_sys.sys_workspace_policies` | `workspace_id` 主键，`require_two_person_approval` | 工作区级审批策略开关（开启后拒绝提案人自批） |

## 2. 策略执行不变式

- **字段读写与脱敏（防 Oracle 泄露）**：
  - 所有脱敏均在 PostgreSQL 投影层通过确定性 SQL 表达式完成（[MaskColumnSQL](../../services/core-engine/internal/gateway/fine_policy.go)），明文不会离开 Core。
  - 被脱敏字段允许按脱敏形式 `read` / `export`，但禁止 `filter`、`sort`、`aggregate`（`GROUP BY` 或指标聚合），防止通过 `WHERE phone = '...'` 枚举探测明文；Registry 同步将其从 `filters` / `defaultSort` 移除并关闭列排序。
  - 多角色合并时，若用户同时持有允许明文读的角色，则返回明文；否则应用脱敏策略。`can_write=false` 拒绝 `CreateRecord` / `UpdateRecord` 写入，并在 Registry 表单投影中设为新建隐藏且编辑只读。
- **参数化行过滤**：
  - 行过滤全部编译为参数化 `$N` SQL 条件（[RowFilterSQL](../../services/core-engine/internal/gateway/fine_policy.go)），若策略引用已停用或未知字段则默认拒绝（fail-closed）。
  - 同一角色的多条行策略按 `AND` 合并；多个授权同一资源操作的角色按 `OR` 合并；仅附带行策略而不授予资源权限的纯限制角色按 `AND` 叠加。
  - 覆盖范围：
    - **CRUD**：`ListRecords` 过滤计数与分页；`CreateRecord` 写入前按 [RowMatchesRecord](../../services/core-engine/internal/gateway/fine_policy.go) 校验新行在范围内；`UpdateRecord` / `DeleteRecord` 将行条件拼入 `WHERE` 与存在性探针（越权记录返回 `NotFound` 不泄露存在性），且更新后二次校验禁止将记录移出行范围。
    - **ChatBI（`readquery`）**：明细查询与聚合统计共用行过滤与脱敏规则。
    - **同步导出（`exportsvc`）**：行数上限计数与流式导出共用行过滤与脱敏规则。
    - **后端插件边界（M4-3）**：[AuthorizePluginData](../../services/core-engine/internal/gateway/fine_policy.go) 输出同一套 `AllowedFields`、`FieldMasks` 与参数化 `RowWhereSQL/Args`。
- **双人审批与角色变更失效**：
  - [decision.go](../../services/core-engine/internal/proposal/decision.go) 在资源咨询锁与 `FOR SHARE` 锁内读取 `sys_workspace_policies.require_two_person_approval`：开启时，若 `row.Owner == p.UserID` 立即拒绝批准并返回 `PermissionDenied`（写入审计日志、不建表不升版），需另一名具备 `sys:schema:approve` 权限的用户确认。
  - 每次请求均在 `principal()` 与 `LockGrants()` 中实时加载并 `FOR SHARE` 锁定角色与策略表（不缓存于 JWT 或 Redis）；通过 [SetUserRoles](../../services/core-engine/internal/gateway/policy_store.go) 调整用户角色时原子替换成员关系并递增 `sys_users.auth_version`，立即使旧人类令牌与所有旧 AI/导出委托令牌全部失效（返回 `Unauthenticated`）。

## 3. 验证命令

```powershell
# 1. Go 静态检查与无库单测（含 fine_policy_test.go）
cd services/core-engine
go vet -mod=readonly ./...
go test -mod=readonly -count=1 ./...

# 2. 隔离 PostgreSQL 16 + Redis 7.4 全包集成验收（含 CRUD/ChatBI/导出/插件策略、双人审批与角色变更失效）
pnpm run test:policies
```
