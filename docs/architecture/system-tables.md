# 系统表、迁移与一致性设计

[0001 初始化 SQL](../../services/core-engine/migrations/0001_init_forma_sys.sql) 定义了 8 张表。本页区分既有字段和建议增量，M1-1 已新增迁移历史及 [0002 工作区约束](../../services/core-engine/migrations/0002_workspace_roles.sql)，M1-2 已新增 [0003 账户版本与审计保护](../../services/core-engine/migrations/0003_identity.sql)，M1-4 已新增 [0004 提案与版本关联](../../services/core-engine/migrations/0004_proposals.sql)。`forma_sys` 和 `app_data` 位于同一个 PostgreSQL 数据库，通过命名空间和角色授权逻辑隔离，以便在同一事务内提交业务 DDL 与注册表。

## 1. 现有模型与缺口

下文用 W 表示 `workspace_id TEXT NOT NULL`，R 表示 `resource TEXT NOT NULL`。MVP 仅接受服务端确定的默认空间。W 不足以保证多个空间中同名业务表的隔离，多租户开放前需另定存储映射。

| 已有表 | 关键字段与现有约束 | 迁移与后续计划 |
| --- | --- | --- |
| `sys_schemas` | UUID 主键，唯一 (W,R)，`current_revision INT`，Data/View/Action 三份 JSONB | M1 校验三份 resource、revision 与行一致。创建写 1，更新按旧版本条件写，受影响行数必须为 1 |
| `sys_schema_revisions` | 唯一 (W,R,revision)，三份 JSONB、`applied_sql TEXT[]`、`reversible`、`proposal_id UUID`、`applied_by` | M1 只追加。对非空 (W,proposal_id) 唯一，关联同空间同资源提案。增加 `restored_from_revision INT NULL`、`plan_hash TEXT`，可逆性由计划计算 |
| `sys_change_proposals` | UUID 主键，(W,R,status,created_at) 索引，`base_revision`、`proposal_payload`、风险、预览 SQL、提交人、审批人、原因与时间 | M1 增加 `request_key TEXT`、`input_hash TEXT`、`plan_hash TEXT`、`expires_at TIMESTAMPTZ`、`result_revision INT NULL`。唯一 (W,proposer_id,request_key) 和 (W,R,id)。相同键不同内容返回冲突 |
| `sys_users` | UUID 主键，唯一 (W,email)，密码摘要、状态 | 0002 已增加唯一 (W,id)，0003 新增 auth_version 和忽略大小写的工作区邮箱索引，[0010](../../services/core-engine/migrations/0010_m5_user_permissions.sql) 新增 `version` 与 `updated_at` 支持管理写乐观锁。账户状态或密码摘要变化后，旧 JWT 不可再用 |
| `sys_roles` | UUID 主键，唯一 (W,code)，`permissions TEXT[]` | 0002 已增加唯一 (W,id)，权限码经白名单校验。[0007](../../services/core-engine/migrations/0007_policies.sql) 已落盘字段、行与双人审批策略表，[0010](../../services/core-engine/migrations/0010_m5_user_permissions.sql) 新增 `is_reserved`、`is_protected`、`version`、`updated_at` 及保留角色防删触发器 |
| `sys_user_roles` | 主键 (user_id,role_id)，分别关联用户和角色，0002 已补 W | 0002 从两侧校验和回填 W，冲突中止。改用 (W,user_id,role_id) 主键及两个带 W 的复合外键，增加 (W,role_id) 索引 |
| `sys_audit_logs` | BIGSERIAL 主键，(W,created_at) 索引，actor/action/resource/target/request_id/metadata | 0002 已增加 (W,request_id) 索引。成功审计同事务落库，拒绝与失败在回滚后独立记账。仅记录结果码、摘要、版本和关联 ID |
| `sys_async_jobs` | UUID 主键，job_type、R、requested_by、params、artifact_path、错误及状态时间 | [0009](../../services/core-engine/migrations/0009_async_export.sql) 已落盘 revision、幂等键、模板编号、尝试次数/上限、worker_id、租约到期、SHA-256 校验和、文件到期与导出行数；唯一 `(W,id)`、幂等部分唯一索引 `(W,requested_by,job_type,idempotency_key)`、索引 `(W,status,updated_at)` 与过期清理索引。`artifact_path` 存私有相对对象键，过期清理后置空并保留记录 |

## 2. 新表草案

除另有说明，每表带 W、`id UUID PRIMARY KEY`、`created_at TIMESTAMPTZ NOT NULL`，引用父表时以 (W,id) 唯一键关联，跨空间引用须由数据库拒绝。

| 阶段与表 | 必要字段 | 约束、生命周期与访问方 |
| --- | --- | --- |
| [M3-1 会话](../../services/core-engine/migrations/0005_ai_sessions.sql) `sys_ai_sessions` | `owner_id UUID`、`title TEXT`、`status TEXT`、`expires_at TIMESTAMPTZ`、`updated_at TIMESTAMPTZ` | 关联同空间用户，索引 (W,owner_id,updated_at)。仅所有者可读，关闭后禁写。创建 24 小时后失效，Core 启动时及每分钟清理最多 500 个过期会话 |
| M3-1 `sys_ai_messages` | `session_id UUID`、`seq BIGINT`、`role TEXT`、`content JSONB`、`request_id TEXT`、`proposal_id UUID NULL` | 以 (W,session_id,seq) 为主键，角色限 user/assistant/tool，关联会话与提案。用户消息只存请求引用，助手只存意图和授权资源。会话删除级联消息，审批和审计独立保留 |
| [M4-2 策略](../../services/core-engine/migrations/0007_policies.sql) `sys_field_policies` / `sys_row_policies` / `sys_workspace_policies` | 字段表含 `(W,role_id,R,field_name)`、`can_read`、`can_write`、`mask_strategy`；行表含 `(W,role_id,R,field_name)`、`operator`（`eq`/`neq`/`in`）、`values_json`；空间表含 `require_two_person_approval` | 关联同空间角色，禁存任意 SQL，`forma_readonly` 与 `PUBLIC` 零权限。每次请求 `FOR SHARE` 实时加载，角色重分配原子递增 `sys_users.auth_version` 使旧授权立即失效 |
| [M4-3 插件](../../services/core-engine/migrations/0008_plugins.sql) `sys_plugins` / `sys_webhook_endpoints` | `plugin_key TEXT`、`version TEXT`、`kind TEXT`、`manifest JSONB`、`digest TEXT`、`config JSONB`、`status TEXT`、`installed_by UUID`；出站端点表含 `(W,endpoint_ref)`、`target_url`、`secret_value` | 唯一 (W,plugin_key,version)，动作绑定精确版本。清单声明能力和配置契约，默认 `disabled`，凭据只存引用，停用后禁止新增调用并落审计 |
| [M4-6 发件箱](../../services/core-engine/migrations/0009_async_export.sql) `sys_outbox` | `event_type TEXT`、`job_id UUID`、`attempt INT`、`available_at TIMESTAMPTZ`、`sent_at TIMESTAMPTZ NULL` | 关联同工作区任务 `(W,job_id)`，唯一 `(W,job_id,attempt)`，未投递事件按 `(W,available_at)` 建部分索引。与任务同事务写入，投递后标记 `sent_at`，可重复投递并由 `ClaimLease` 防重入 |
| [M5-02 重验凭证](../../services/core-engine/migrations/0010_m5_user_permissions.sql) `sys_reauth_tokens` | `token_hash TEXT`、`actor_id UUID`、`action TEXT`、`target_user_id UUID`、`expected_version INT`、`expires_at TIMESTAMPTZ`、`consumed_at TIMESTAMPTZ NULL` | 主键 `(W,token_hash)`，外键关联同工作区操作者，`forma_readonly` 与 `PUBLIC` 零权限。特权身份、受保护账号停用与重置密码强制绑定一次性重验令牌 |
| [M6-01 长期会话](../../services/core-engine/migrations/0012_m6_copilot_threads.sql) `sys_copilot_threads` / `sys_copilot_turns` / `sys_copilot_thread_summaries` / `sys_copilot_retention_policies` / `sys_copilot_purge_tombstones` | 会话表含 `(W,owner_id,status,pinned,last_active_at,id)`、乐观锁 `version`、可空 `current_session_id`（`ON DELETE SET NULL (current_session_id)`）；轮次表含 `(W,owner_id,thread_id,turn_key)` 唯一幂等键、`fingerprint`、脱敏正文、受控 `query_spec`、`proposal_id` 与 `sensitivity_flags` | 与 24 小时执行会话 `sys_ai_sessions` 彻底解耦：清理短期会话置空引用不删长期历史；删会话不级联提案或审计；`forma_readonly` 与 `PUBLIC` 零权限；所有读写仅限本人 BFF 真人会话并实时按当前权限复核与裁剪 |

AI 会话与任务状态由 Go 的受限 RPC 读写。Python Worker 按任务租约领取工作，回报结果时同时校验任务、执行者和尝试号。任务从 queued 到 running，再到 succeeded 或 failed。租约超时可有限重试，超限转 failed。轮询和下载复核所有权、当前权限和过期时间。过期文件清除后仅保留审计摘要。

## 3. 审批与提交事务

1. Go 根据身份与请求键去重，加载基准版本，规范化 Patch，推导默认视图和动作。在隔离临时库用同版本结构与合成数据预演，线上仅做只读目录与约束预检。沙箱成功不能保证真实数据符合新约束。
2. 存储不可编辑的 pending 提案。摘要覆盖空间、资源、基准版本、规范化变更、目标三层快照、计划器版本、风险和 SQL 计划。修改任一项需要新提案。审批卡片按 ID 从 Go 读取，不信任模型生成的说明。
3. 接到人工确认后，先验证服务身份与审批人权限。在事务内先设 `lock_timeout=3s`、`statement_timeout=15s`，再按 (W,R) 取事务级 advisory lock，锁定提案及已有注册表行。新建资源也取同一把资源锁。复查权限、状态、有效期、版本、计划摘要及真实库前置条件。
4. 同一已应用提案的合法重放返回原结果。过期、已驳回或版本过旧禁止执行。`pending → approved → applied` 在同一事务完成，`approved` 仅为事务中间态。DDL、三层快照、当前指针、结果版本和成功审计必须全部提交。驳回以条件更新 `pending → rejected` 与确认互斥。
5. 失败时事务整体回滚，保留 pending 并记录独立失败审计，超时不自动重放写入。提交后失效缓存，按 (W,R,revision) 缓存不可变快照。读取当前版本以 PG 为准，权限过滤在读取后逐请求执行。断线先查提案结果。
6. 回退以当前版本为基准创建新提案。对比目标快照与真实结构，支持视图、动作和可安全恢复的停用列。应用后版本继续递增，原 applied 历史保留。现有 `rolled_back` 枚举仅兼容历史。业务行恢复走备份流程。

## 4. 迁移与恢复验收

- 保留 0001。新迁移由单一执行器加锁，记录版本与校验和。已有卷先核对表结构再登记基线，空卷初始化和升级走相同版本序列，避免重复运行引导脚本。
- 先加可空字段，回填并检查重复键、跨空间引用和孤立记录，再收紧约束。历史提案缺可信摘要时禁止直接批准，重新提交。不可恢复的数据冲突中止迁移并输出记录 ID。
- 引导角色负责建库、扩展和角色配置。Core 运行账户只持有必要的系统表 DML 和业务 DDL 权限，查询账户只读。迁移后验证新建表授权、旧卷升级、重复运行、故障回滚和备份还原。用两个并发确认请求验证仅一个新版本，再断开 Redis 验证读到最新配置。
