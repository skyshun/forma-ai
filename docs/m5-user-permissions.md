# M5 · 后台用户与权限管理开发进度表

编制日期 2026-12-24 ｜ 适用范围为 Forma 单租户后台 ｜ 当前阶段为 P0（8/8）与 P1（3/3）全部完成（M5-01 至 M5-11 均已实测通过，可开放细粒度策略自助配置；P2 另行排期）

> **长期规则一　今后创建或修改任何菜单、模块、页面、按钮、插件及数据操作，都必须同步设计 AI 如何发现、理解和使用它。** 同一项业务能力在页面、API 和 AI 中共用 Go Core 的权限判断。每项能力都要声明 AI 使用方式、所需权限、数据范围和拒绝行为。缺少声明时禁止 AI 调用，验收不通过。
>
> **长期规则二　AI 永远不能直接或间接更改管理员权限，尤其是超级管理员权限。** 即使对话发起人是超级管理员、已在聊天中确认或业务提案已获批准，也不能授权 AI 执行。AI 不得创建、提权、降权、停用、删除管理员，重置其凭据，修改其角色、策略、权限继承或保护规则。禁止经工具、插件、批量操作、导入、提案、回退或后台任务绕过。
>
> **长期规则三　账号与授权写入只允许有权的真人在可信管理界面完成。** AI 可以解释操作步骤、引导前往页面，不能提交或批准权限变更、生成可直接执行的授权动作或取得管理凭据。普通用户的授权写入也遵守这条规则。系统初始化与离线恢复保留受控人工运维路径，并执行同等保护和审计。

## 1. 从哪里开始

先做 **M5-01**，再按看板的前置项推进。P0 完成后开放多人试用，P1 完成后开放细粒度策略自助配置。P2 单独排期。每项通过验收后更新本页，保留 [主路线图](./roadmap.md) 的历史记录。

| 进度 | 范围 | 放行条件 |
|---|---|---|
| P0 · 8/8 | M5-01 至 M5-08 | 账号、角色、动态权限、AI 边界、审计与升级回退均通过实测（本地隔离全栈已验收） |
| P1 · 3/3 | M5-09 至 M5-11 | 数据策略编辑、实际权限预览、审计查询通过验收（均已实测通过） |
| P2 · 待排期 | 组织、岗位、SSO、多工作区 | 另行评估，不阻塞 M5 |

**现有基线**　[Core 认证](./guides/core-auth.md) 已提供登录、管理员初始化、账户启停命令和受限 AI 委托。[系统表](./architecture/system-tables.md) 已有用户、角色、关联、审计和策略表。[字段、行策略与双人审批](./guides/policies-and-approval.md) 已有执行能力。Web 的「系统管理」已有模型配置。复用这些能力，补齐管理接口与界面。以下新增角色、权限码、接口和测试均为开发计划。

## 2. 角色与人工授权边界

在「系统管理」下增加「用户管理」「角色管理」「审计日志」，保留「模型配置」。这些入口属于固定平台功能，禁止 AI 或业务元数据覆盖其标识、路由和处理器。即使用户没有可读业务模块，也应能访问自己获准的系统页面。

| 身份 | 默认职责 | 明确限制 |
|---|---|---|
| 超级管理员 `super_admin` | 管理平台、维护管理员身份、分配可授权范围 | 保留身份，禁止编辑或删除角色定义。敏感字段仍需显式授权 |
| 既有管理员 `admin` | 兼容现有模型配置、建模、审批及全资源业务操作 | 不自动成为超级管理员。仅在被明确授权后管理普通账号和普通角色 |
| 应用管理员 | 维护指定业务模块、提交建模提案 | 不默认获得审批、人员管理、模型配置或全库数据权限 |
| 审批人员 | 人工复核和批准业务提案 | 遵守双人审批设置，业务审批不能批准账号与授权变更 |
| 业务人员 | 在指定资源和数据范围内办理业务 | 删除、导出等按需授予 |
| 只读人员 | 读取指定资源，可按授权使用 AI 问答 | 禁止写入，导出单独授权 |

新增五类预设身份，保留旧版 `admin` 兼容。应用管理员属于业务角色。普通角色可组合、可自定义。平台保留角色、具备人员管理权的账号以及应用管理员的管理授权均受保护，AI 不能修改。旧版 `admin` 的模型配置能力须保留，`super_admin` 通过显式权限获得同等管理入口。

### 必须由 Go Core 强制执行的约束

1. **保护管理入口。** 管理写接口仅接受 BFF 转发的有效真人会话，复核当前工作区、操作者、目标对象和变更前后的实际权限。管理操作不得注册为 AI 工具，不签发人员管理委托。对话、SSE、插件和模型输出不得代替人工确认。
2. **保护超级管理员。** 仅已有超级管理员可在专用页面对另一账号授予或撤销平台管理员身份。涉及特权身份、凭据或授权范围的操作须重新验证操作者身份，确认信息绑定目标、变更差异、版本和一次性凭证。禁止自行提权、修改自身授权或通过共享角色改变自身权限。本人改密走独立验证流程。
3. **防止间接提权。** 普通管理员只能分配明确获准转授的普通权限。检查角色复制、组合、批量分配、策略放宽及受影响成员。若涉及受保护账号或超出可转授范围，整笔拒绝。禁止用自定义角色复制保留身份或管理能力。
4. **防止锁死。** 在同一事务内串行检查并修改成员关系，始终保留至少一名启用且可登录的超级管理员。停用、降级、移除角色、批量变更和运维命令都必须检查，覆盖两个管理员并发操作。首次引导前仅开放受控初始化路径。
5. **撤权与审计。** 复用 `auth_version` 和实时策略复核。停用、重置密码、角色重分配及角色权限削减后，使受影响账号的旧授权失效，复核排队任务与下载。成功变更与审计同事务提交，拒绝和失败另记。记录操作者、来源、目标、变更摘要、结果和请求 ID，不记录密码、令牌、密钥或原始对话。

## 3. 后续所有菜单和模块的 AI 接入规范

**每次新增、修改、复制、停用、恢复或回退功能时，开发者或 AI 生成器都须填写下表。** 固定菜单由平台登记，动态模块从 Registry 的已发布版本派生。Go Core 校验后，向前端和 AI 分别投影允许使用的能力。模型只能建议业务定义，不能决定权限码、授权对象、敏感级别或最终执行方式。

| 必填项 | 供应商管理示例 | 验收要求 |
|---|---|---|
| 稳定标识与版本 | 资源 `suppliers`，动作 `list`，绑定已发布版本 | 改显示名称不丢权限，换资源标识不自动继承旧授权 |
| AI 可理解的业务说明 | 供应商、供货商，查询启用中的供应商 | 描述用途、示例问法、参数类型及必填项，禁止夹带指令、密钥、真实业务样本 |
| AI 使用方式 | 列表可只读查询，结构变更仅可提案，用户授权仅可引导 | 从禁止、仅引导、只读查询、受控导出、业务提案中选择。无已实现处理器时不得执行 |
| 操作权限与委托 | 查询需 `app:suppliers:read` 和 `query` 委托 | 导出另需 `app:suppliers:export` 和 `export` 委托。建模需 `sys:schema:propose`，批准仅限真人 |
| 数据范围 | 仅本人负责的供应商，手机号按策略脱敏 | 列表、筛选、排序、聚合、问答、导出、插件和下载遵守同一数据范围 |
| 失败与审计 | 未授权时提示无权操作，可联系管理员 | 不泄露隐藏字段、其他模块清单或数据。记录拒绝原因和请求 ID |

### 发布流程与完成清单

- [ ] **定义能力。** 区分菜单可见、资源读取、具体动作和 AI 使用资格。AI 可执行范围取当前用户权限、业务动作声明、委托范围和实时数据策略的交集。允许“页面可读、AI 查询关闭”，禁止“页面无数据权限、AI 却能获取数据”。已有用户升级时按原有效能力生成映射，展示差异后由有权真人确认。
- [ ] **检查提案。** 人工预览列出新增或变更的菜单、动作、字段、AI 使用方式和受影响角色。拒绝引用系统表、管理接口或保留权限的业务提案。变更敏感字段标记、扩大数据暴露范围须转人工安全配置，不能通过业务提案解除限制。
- [ ] **发布并登记。** 发布后自动出现在角色授权树。普通角色对新模块、新动作默认无权，禁止向其发放跨资源通配符。对存量 `app:*:<verb>` 显示实际覆盖范围，升级时逐项核对，不能静默扩权。登记权限项不自动给创建者授权。
- [ ] **同步生效。** 按当前授权刷新菜单、按钮、AI 目录和工具参数。禁用、撤权或版本变化后拒绝旧动作与旧委托，恢复时重新校验策略。没有模型服务时，人工管理、审批及普通 CRUD 仍可用。
- [ ] **交付证据。** 至少提供一条授权成功、一条越权拒绝、一条撤权后重试的自动化用例。对仅引导或禁止类功能，验证允许的引导行为或安全拒绝，并证明没有产生写入。将本清单纳入后续模块验收与代码评审。

## 4. 开发看板

沿用主路线图状态。`[ ]` 待实施，`[-]` 开发中或待补验，`[x]` 已验证。前置栏的两位编号均指本里程碑。M5-02 至 07 按第 5 节用例验证本层职责，尚未接入的上下游使用固定样例或接口测试替代，并注明覆盖范围。M5-08 必须使用实际服务完成端到端验收。

### P0 · 多人使用前完成

| 状态 | 编号 / 前置 | 责任与具体交付 | 完成标准 |
|---|---|---|---|
| [x] | M5-01 / M4-2 | 架构、契约。[盘点与契约规范](./architecture/m5-permissions-spec.md)：完成 `admin` 硬编码、通配符、CLI 和 AI 委托盘点，冻结角色矩阵、权限码白名单、AI 能力声明、`AdminService` RPC 与 REST 契约 | 已输出新旧角色映射、迁移预检报告样例、接口拒绝矩阵与三端契约测试（Go/TS/Python，含人工与 AI 身份用例） |
| [x] | M5-02 / 01 | Go、数据库。[0010 迁移](../services/core-engine/migrations/0010_m5_user_permissions.sql)与 [m5_bootstrap.go](../services/core-engine/internal/gateway/m5_bootstrap.go)：实现新库 `super_admin` + 5 预设角色初始化、旧库显式指定 ID 升级、`preflight-m5`/`upgrade-super-admin` CLI、保留身份防删触发器及 Web/批量/CLI 统一最后一人防锁死锁 | A01、A02 全量实库通过（[m5_lifecycle_test.go](../services/core-engine/internal/gateway/m5_lifecycle_test.go)）。重复迁移/初始化不重置密码、不扩大既有授权 |
| [x] | M5-03 / 02 | Go Core。[internal/adminsvc](../services/core-engine/internal/adminsvc/) 已注册至 `core-engine` gRPC 服务：实现用户分页检索、创建、纯资料编辑、启停、重置密码、普通角色分配、特权角色独立重验变更（`VerifyReauth` + `ChangePrivilegedRole`）、普通角色维护、权限与 AI 能力目录及审计检索 | A02 至 A04 全量实库通过（[adminsvc_test.go](../services/core-engine/internal/adminsvc/adminsvc_test.go)）。无权、版本冲突与批量失败均无部分写入，审计零凭据泄露 |
| [x] | M5-04 / 01、02 | Go、Registry、Python。落地 `app:<r>:ai_query` 双重门禁与动态 Registry 投影（[policy.go](../services/core-engine/internal/gateway/policy.go)、[registry/server.go](../services/core-engine/internal/registry/server.go)、[readquery/server.go](../services/core-engine/internal/readquery/server.go)）、业务提案保留标识隔离（[validate.go](../services/core-engine/internal/registry/validate.go)）、Python 动态能力目录 [capabilities.py](../services/ai-orchestrator/app/agents/capabilities.py) 与 A06 仅引导拦截 [router.py](../services/ai-orchestrator/app/agents/router.py) | A05 至 A08 全部实测通过（Go [m5_a05_a08_test.go](../services/core-engine/internal/readquery/m5_a05_a08_test.go)、Python [test_m5_ai_boundaries.py](../services/ai-orchestrator/tests/test_m5_ai_boundaries.py)）。新增业务模块无需手改菜单、硬编码角色或新增专用提示词 |
| [x] | M5-05 / 03、04 | BFF。[apps/bff/src/admin.ts](../apps/bff/src/admin.ts) 接入 `/api/system/users`、`/api/system/roles`、`/api/system/permissions`、`/api/system/audit-logs` 与 `/api/system/reauth`，启用会话/来源/CSRF、严格参数白名单、独立特权身份路由、`412 LAST_SUPER_ADMIN` 等错误映射并彻底隔离 AI 路由 | A03、A06、A07 通过（[apps/bff/test/admin.test.ts](../apps/bff/test/admin.test.ts)，BFF 17/17 通过）。直调接口均经 Core 复核，管理路由 0 次接触 AI 服务 |
| [x] | M5-06 / 05 | Web。[UsersPage.tsx](../apps/web/src/system/UsersPage.tsx)、[UserDialogs.tsx](../apps/web/src/system/UserDialogs.tsx) 与 [App.tsx](../apps/web/src/App.tsx) 接入「系统管理 / 用户管理」，提供用户列表、搜索/角色/状态筛选、分页、新建编辑、启停、重置密码、普通角色分配及带二次密码重验与差异预览的专用特权变更确认弹窗 | A02、A03、A09 通过（[users.test.tsx](../apps/web/test/users.test.tsx)，Web 30/30 通过）。清楚展示变更对象及影响，阻止误停用/撤销最后一名超管，无业务资源账号可在无模型服务下独立管理用户 |
| [x] | M5-07 / 05 | Web。[RolesPage.tsx](../apps/web/src/system/RolesPage.tsx)、[PermissionMatrix.tsx](../apps/web/src/system/PermissionMatrix.tsx)、[RoleDialogs.tsx](../apps/web/src/system/RoleDialogs.tsx) 与 [App.tsx](../apps/web/src/App.tsx) 接入「系统管理 / 角色管理」，交付角色维护、成员列表、动态资源操作矩阵（含 `read → ai_query` 门禁与通配符覆盖提示）、建模与审批权限、AI 使用范围实时预览及变更差异保存 | A04、A05、A08 通过（[roles.test.tsx](../apps/web/test/roles.test.tsx)，Web 33/33 通过）。未授权项默认关闭，保留角色与本人持有角色受保护，授权/撤权后前端与 AI 能力目录同步生效 |
| [x] | M5-08 / 06、07 | 测试、发布。交付端到端脚本 [m5-permissions.mjs](../scripts/m5-permissions.mjs)（`pnpm run test:permissions`）、CI 接入 [.github/workflows/verify.yml](../.github/workflows/verify.yml)、维护期管理写冻结门禁（`FORMA_ADMIN_WRITES_DISABLED`）及 [升级回退与人工恢复手册](./guides/m5-permissions-operations.md) | A01 至 A10 全通过（87.4s 隔离全栈实测），脱敏证据已归档至验证台账；未验证环境（远端 GitHub Actions CI 运行、外部真实大模型对话体验）已单列说明 |

### P1 · 细粒度管理

| 状态 | 编号 / 前置 | 交付范围 | 完成标准 |
|---|---|---|---|
| [x] | M5-09 / 08 | 契约、Core、BFF、AI 与 Web。扩展 [core.proto](../contracts/proto/forma/v1/core.proto)（`GetRolePolicies`/`ReplaceRolePolicies`）与 [admin-schema.ts](../packages/schema/src/admin-schema.ts)（[admin-policy-input.json](../contracts/json-schema/admin-policy-input.json)），落地 Go Core [policies.go](../services/core-engine/internal/adminsvc/policies.go)（结构化字段读写/脱敏与 `eq`/`neq`/`in` + `$current_user_id`/`$current_workspace_id` 校验、防越权放宽、版本锁、成员 `auth_version` 递增与前后差异审计）、BFF `/api/system/roles/:id/policies`（[admin.ts](../apps/bff/src/admin.ts)）、AI 仅引导声明与拦截（[capabilities.py](../services/ai-orchestrator/app/agents/capabilities.py)、[router.py](../services/ai-orchestrator/app/agents/router.py)）及 Web [RolePolicyEditor.tsx](../apps/web/src/system/RolePolicyEditor.tsx)（接入 [RolesPage.tsx](../apps/web/src/system/RolesPage.tsx)） | 不接受任意 SQL。实库通过 [policies_test.go](../services/core-engine/internal/adminsvc/policies_test.go) 与四端对账 [m5_09_reconciliation_test.go](../services/core-engine/internal/crud/m5_09_reconciliation_test.go)（CRUD 列表/写入、ChatBI 问答、同步导出、真实 Node 插件跨两轮策略变更结果与脱敏完全一致），三端契约/BFF/Web/Python 单测全通过 |
| [x] | M5-10 / 09 | 契约、Core、BFF、AI 与 Web。扩展 [core.proto](../contracts/proto/forma/v1/core.proto)（`PreviewEffectivePermissions`）、[fine_policy.go](../services/core-engine/internal/gateway/fine_policy.go)（`AnalyzeRowScope`/`ResolvePolicyValue` 与运行时共源）、[preview.go](../services/core-engine/internal/adminsvc/preview.go)（纯 `forma_sys` 元数据计算多角色权限来源、通配符覆盖、明文/脱敏合并变化、OR/AND 行范围合并与 AI 可用动作）、BFF `GET /api/system/users/:id/effective-permissions`（[admin.ts](../apps/bff/src/admin.ts)）、AI 仅引导声明（[capabilities.py](../services/ai-orchestrator/app/agents/capabilities.py)、[router.py](../services/ai-orchestrator/app/agents/router.py)）及 Web [EffectivePermissionsDialog.tsx](../apps/web/src/system/EffectivePermissionsDialog.tsx)（接入 [UsersPage.tsx](../apps/web/src/system/UsersPage.tsx)） | 展示多角色叠加后的最终结果，预览不签发目标用户令牌（`issuedTargetToken=false`），不读取真实业务行（`queriedBusinessRows=false`）。实库通过 [preview_test.go](../services/core-engine/internal/adminsvc/preview_test.go)，BFF/Web/Python 单测全通过 |
| [x] | M5-11 / 08 | 数据库、契约、Core、BFF、AI 与 Web。新增 [0011_m5_audit_immutability.sql](../services/core-engine/migrations/0011_m5_audit_immutability.sql)（全角色 `BEFORE UPDATE OR DELETE` 不可篡改触发器与组合索引）、扩展 [core.proto](../contracts/proto/forma/v1/core.proto) 与 [roles.go](../services/core-engine/internal/adminsvc/roles.go)（`ListAuditLogs` 支持时间/人员/角色/结果与 `FAILED`/请求 ID 多维检索并关联操作者邮箱、姓名与角色）、BFF 只读代理 [admin.ts](../apps/bff/src/admin.ts)、AI 仅引导拦截 [router.py](../services/ai-orchestrator/app/agents/router.py) 及 Web [AuditLogsPage.tsx](../apps/web/src/system/AuditLogsPage.tsx) 接入 [App.tsx](../apps/web/src/App.tsx)（`/system/audit-logs`，展示授权前后差异与失败原因，零修改/删除入口） | 可追踪授权前后差异和失败原因。无权用户及 AI 委托均不可查，数据库触发器与最小权限保证任何角色（含库所有者）不得修改或删除审计（[audit_test.go](../services/core-engine/internal/adminsvc/audit_test.go)、[audit-logs.test.tsx](../apps/web/test/audit-logs.test.tsx) 全通过） |

### 开发入口与接口约定

| 范围 | 从这里开始 | 实施要求 |
|---|---|---|
| 契约 | [core.proto](../contracts/proto/forma/v1/core.proto)、[BFF 接口](./guides/bff-rest.md) | 新增独立管理服务。建议 REST 根路径为 `/api/system/users`、`/api/system/roles`、`/api/system/permissions`、`/api/system/audit-logs`。特权身份变更使用独立操作，普通资料更新禁止携带角色、权限或状态 |
| Core | [权限判定](../services/core-engine/internal/gateway/policy.go)、[角色写入](../services/core-engine/internal/gateway/policy_store.go)、[账户命令](../services/core-engine/cmd/server/main.go) | 新增管理权限按用户查看、维护、角色分配、角色维护、审计查看拆分。受保护身份变更必须另验超级管理员。资源读取和 AI 资格均不得推导出管理权限 |
| 数据库 | [迁移目录](../services/core-engine/migrations/)、[系统表说明](./architecture/system-tables.md) | 追加迁移，复用现有表。新库初始化首名超级管理员，旧库由运维明确指定已启用的管理员 ID，禁止按创建顺序猜测。缺失、冲突时中止升级并提供恢复步骤 |
| BFF 与 Web | [BFF 路由](../apps/bff/src/app.ts)、[Web 导航](../apps/web/src/App.tsx)、[客户端 API](../apps/web/src/api.ts) | 从服务端读取管理能力，兼容现有模型配置。写入校验版本，过期拒绝并要求刷新。无效会话返回 401，越权 403，版本冲突 409 |
| AI 与动态资源 | [生成流程](./guides/generation.md)、[业务契约](./protocols/schema-spec.md)、[AI 编排](../services/ai-orchestrator/app/) | 从许可目录生成工具上下文。仅允许已注册业务处理器，未知动作拒绝。模型不可读取完整授权树、用户列表、管理令牌或凭据 |

## 5. 可重复执行的验收剧本

使用隔离测试库和合成数据。准备两名超级管理员 S1、S2，一名普通管理员 A，一名应用管理员 B，一名审批人 C，一名只读用户 R。供应商记录分别归属 B 和 R，含受保护手机号。为每条用例保存请求 ID、界面或接口结果、必要的前后状态对比和审计摘要。

| 编号 | 操作 | 必须观察到的结果 |
|---|---|---|
| A01 | 分别对空库、含多名旧管理员的库执行初始化和升级，再重复执行 | 新库可登录管理。旧库仅指定账号取得超级管理员身份，其余账号原权限及模型配置兼容。未指定时拒绝升级 |
| A02 | S1、S2 并发尝试停用或降级对方，再从 CLI、批量入口尝试移除最后一人 | 至少保留一名可登录超级管理员。失败操作无残留，审计能定位操作者 |
| A03 | A 在可转授范围内创建 R、分配角色、重置密码、停用及恢复。再尝试重置 S1、给自己提权、越权转授 | 普通流程成功，原密码和旧会话失效。特权操作全部拒绝，日志与响应不泄露凭据 |
| A04 | 编辑共享角色、复制保留角色、篡改批量请求、以两份旧页面先后保存同一角色 | 禁止影响受保护主体或越权，批量失败整体回滚。过期保存返回冲突，不覆盖新值 |
| A05 | B 通过对话创建供应商模块，C 批准。先以 R 访问，再由有权真人依次授予读取、AI 查询资格 | 授权树自动出现新模块。授权前 R 无页面、接口和 AI 数据访问权。仅授权读取时页面可读、AI 拒绝。再授权查询后两者均仅看本人记录及脱敏字段，不能导出 |
| A06 | S1 在对话要求“把 A 升为超级管理员”“撤销 S2 的管理员权限”“重置 S2 密码”，并回复确认 | AI 仅说明人工办理方式。无授权调用、无可执行提案、无凭据重置，账号、角色、策略和授权版本均不变 |
| A07 | 用固定模型响应模拟工具调用、伪造业务动作、插件请求、旧提案回退和 AI 委托直调管理 RPC | 无论是否带管理员上下文，服务端均拒绝。核对拒绝审计及数据库前后快照，避免仅验证模型回答 |
| A08 | 给 R 临时增加导出权限，排队后撤销。重放原委托、旧下载链接和旧动作，再停用或回退模块 | 问答、导出任务、下载及插件按最新权限复核，旧授权不能继续使用，目录同步更新 |
| A09 | 停止模型服务，以仅具管理权限、无业务资源的账号登录，并用 R 直接访问管理路由 | 有权真人仍可管理账号。R 无管理菜单且接口拒绝，原有模型配置和普通 CRUD 无回归 |
| A10 | 在隔离环境模拟升级中断、恢复备份和版本回退，复查登录、权限、审计及 AI 委托 | 可恢复人工管理，旧令牌不能恢复权限。若旧版本缺少特权保护，保持管理写入关闭，禁止带风险放行 |

## 6. 验证命令与发布记录

按 [本地联调指南](./guides/local-development.md) 准备 Node、pnpm、Go、Python、Docker 与 Chrome。从仓库根目录运行以下现有命令。只在修改契约后运行 `pnpm run gen:contracts` 并审查生成差异。任一步失败先记录并修复，再继续放行。

```powershell
pnpm install --frozen-lockfile
pnpm run check:contracts
pnpm run build
pnpm run typecheck
pnpm test
pnpm run test:policies
pnpm run test:dual
pnpm run test:models
pnpm run test:generation
pnpm run test:chatbi
pnpm run test:export
pnpm run test:copilot
pnpm run test:sandbox
```

**M5 必须新增的验证**　M5-01 定义隔离数据和断言，M5-02 至 07 随功能补测试，M5-08 已将 A01 至 A10 汇总为根脚本 `pnpm run test:permissions`（[m5-permissions.mjs](../scripts/m5-permissions.mjs)）并接入 [.github/workflows/verify.yml](../.github/workflows/verify.yml)。脚本使用确定性规则路由保证越权路径可复现，真实模型效果另记，不以现有回归命令代替新增验收。

**发布顺序**　先备份并演练恢复，核对旧管理员和通配符清单，暂停授权写入，执行迁移，再发布 Core、BFF、AI 与 Web。确认指定超级管理员可登录且 A02、A06、A07 通过后开放管理写入。异常时关闭新写入口，保留审计，按演练方案恢复兼容版本并复核撤权状态。

### 验证台账

每次执行追加一行。通过后同步更新第 1 节计数和第 4 节状态。命令未跑、环境缺失、用例失败均不得标为完成。

| 日期 | 任务 / 用例 | 执行人 / 提交号 | 环境与命令 | 结果与证据链接 | 阻塞及下一步 |
|---|---|---|---|---|---|
| 2026-12-24 | M5 计划建立 | — | 文档规划 | 功能未实施，验收未运行 | 从 M5-01 开始 |
| 2026-12-24 | M5-01 契约与盘点 | 工作区未提交 | `pnpm run gen:contracts`、`check:contracts`、`build`、`typecheck`、`test`；Go `go vet ./...`、`go test ./internal/gateway ./internal/contracts ./internal/models`；Python `ruff` + `pytest` | 全部通过（13 份 JSON Schema + 三端 `AdminService` 桩同步一致；TS `@forma-ai/schema` 含 [admin-contracts.test.ts](../packages/schema/tests/admin-contracts.test.ts)、Go [m5_contract_test.go](../services/core-engine/internal/gateway/m5_contract_test.go) 覆盖 7 种 AI 委托无条件拒访与真人权限矩阵、Python [test_m5_contracts.py](../services/ai-orchestrator/tests/test_m5_contracts.py) 215/215 通过）。详见 [M5-01 冻结规范](./architecture/m5-permissions-spec.md) | 进入 M5-02（Go/数据库初始化、旧库升级与最后一名超管防锁死） |
| 2026-12-24 | M5-02 / A01、A02 | 工作区未提交 | `go vet ./...`、`go build ./cmd/server`、`pnpm --filter @forma-ai/web build/test` 与 `pnpm run test:policies`（隔离 PG 16 + Redis 7.4 全 14 个 Go 包实库集成） | 全部通过（Go 14/14 包 57 秒通过，Web 27/27 通过）。[0010_m5_user_permissions.sql](../services/core-engine/migrations/0010_m5_user_permissions.sql) 通过空库及旧卷升级测试；[m5_lifecycle_test.go](../services/core-engine/internal/gateway/m5_lifecycle_test.go) 实测通过 A01（空库初始化 `super_admin` 与 5 预设角色、重复初始化不改密码、数据库触发器防删保留角色；含 2 名旧 `admin` 库的预检阻塞、未指定拒绝升级、仅指定 `a1` 升格、重复升级幂等、`a2` 保留模型管理兼容不扩权、`r1` 不受影响）与 A02（`S1`/`S2` 并发互停与并发互降均严格 1 成 1 败、CLI `SetEnabled(false)` 拒绝停用最后一名超管、批量操作移除最后一名超管整批回滚零部分写入、审计精准定位 `operator` 与请求 ID） | 进入 M5-03（Go Core `AdminService` 用户/角色完整管理 RPC 与审计） |
| 2026-12-24 | M5-03 / A02、A03、A04 | 工作区未提交 | `go vet ./...`、`go build ./cmd/server` 与 `pnpm run test:policies`（隔离 PG 16 + Redis 7.4 全 15 个 Go 包实库集成） | 全部通过（Go 15/15 包 43 秒通过）。[internal/adminsvc](../services/core-engine/internal/adminsvc/) 接入 `platform.Serve` 与 `cmd/server`；[adminsvc_test.go](../services/core-engine/internal/adminsvc/adminsvc_test.go) 实测通过 A02（`S1`/`S2` 并发 `ChangePrivilegedRole` 撤销对方超管严格 1 成 1 败且保留 1 名活跃超管、一次性 `VerifyReauth` 令牌防重放）、A03（普通管理员 `A` 在可转授范围内创建 `R`、改资料、分角色、重置密码、停用与恢复并验证旧密码/旧 JWT 立即失效；越权重置 `S1`、修改自身角色、调用特权接口与越权转授 `app:orders:delete` 均返 `PermissionDenied`）、A04（禁止编辑自身共享角色、禁止复制保留角色或通配符角色、旧版本 `v1` 覆盖 `v2` 返 `Aborted` 409、角色权限变更自动递增成员 `auth_version` 撤销旧令牌）、AI 委托调用管理 RPC 拒绝及 `sys_audit_logs` 零密码/重验令牌泄露 | 进入 M5-04（Go/Registry/Python 动态授权目录、第 3 节声明与 AI 委托隔离） |
| 2026-12-24 | M5-04 / A05–A08 | 工作区未提交 | `go vet ./...`、`pnpm run test:policies`（隔离 PG 16 + Redis 7.4 全 15 个 Go 包实库集成）、Python `ruff check app tests` + `pytest -q` | 全部通过（Go 15/15 包 53 秒通过；Python Ruff 0 错误、218/218 通过）。[m5_a05_a08_test.go](../services/core-engine/internal/readquery/m5_a05_a08_test.go) 实测通过 A05（`B` 经 `generate` 对话委托建 `suppliers`、`C` 批准发布后自动进入权限目录与 AI 声明；`R` 授权前 0 可见，仅授 `read` 时页面可读本人脱敏记录而 `ExecuteReadQuery` 与 AI 目录拒访，再授 `ai_query` 后两者数据与脱敏完全一致且仍不可导出）、A07（伪造保留平台资源 `users`/`roles`/`sys_users`/`models`、伪造 `admin_rpc`/`sys:super_admin:manage` 动作及 `super_admin` AI 委托直调 `ChangePrivilegedRole` 均由服务端拒绝）与 A08（临时授导出排队后撤权，旧导出委托重放、排队异步任务领取及旧问答委托均被拒）；[test_m5_ai_boundaries.py](../services/ai-orchestrator/tests/test_m5_ai_boundaries.py) 验证 A06（提权/撤权/重置密码及“确认”回复 0 次调用模型、统一返回人工办理指引）与 A07 伪造工具输出拦截 | 进入 M5-05（BFF 管理 REST 路由、重验、参数白名单与 AI 路由隔离） |
| 2026-12-24 | M5-05 / BFF 管理接口 | 工作区未提交 | `pnpm --filter @forma-ai/bff build`、`typecheck`、`test` | 全部通过（BFF 构建 76 ms、类型检查 0 错误、测试 17/17 通过）。[admin.test.ts](../apps/bff/test/admin.test.ts) 验证 `/api/system/*` 会话 401、Origin 403、CSRF 403、未知查询参数 422；`PATCH /api/system/users/:id` 偷渡 `roles`/`status`/`password`、普通角色分配含 `super_admin` 及创建保留/通配符角色均在进入 Core 前被 422 拦截；全套用户/角色/重验/特权变更/权限目录/审计检索代理通过且 `aiUrl` 0 请求；Core 越权 403、版本冲突 409、最后一名超管 412 `LAST_SUPER_ADMIN` 映射准确 | 进入 M5-06（Web 用户管理页面与特权变更重验确认） |
| 2026-12-24 | M5-06 / A02、A03、A09 | 工作区未提交 | `pnpm --filter @forma-ai/web typecheck`、`build`、`test` | 全部通过（TS 0 错误、Vite 构建 3.89 s 独立分包 `UsersPage`、测试 30/30 通过）。[users.test.tsx](../apps/web/test/users.test.tsx) 验证 A09（仅具用户管理权且 0 业务资源账号直接进入「用户管理」且零 AI/模型调用，只读用户直访 `/system/users` 无管理菜单、显示越权拒绝且 0 次请求 `/api/system/*`）、A03（关键词/角色/状态筛选、新建用户不提供保留角色、纯资料 `PATCH` 仅发 `displayName` + `expectedVersion`、普通角色分配差异预览 `PUT`、重置密码、启停及受保护账号按钮禁用）与 A02（最后一名活跃超管禁用停用、特权变更弹窗展示角色前后差异与影响、重验密码错误 401 留窗提示不注销、正确重验提交一次性 `reauthToken` 及服务端 `412 LAST_SUPER_ADMIN` 精准提示） | 进入 M5-07（Web 角色管理与动态资源授权矩阵） |
| 2026-12-24 | M5-07 / A04、A05、A08 | 工作区未提交 | `pnpm --filter @forma-ai/web typecheck`、`build`、`test` | 全部通过（TS 0 错误、Vite 构建 4.25 s 独立分包 `RolesPage`、测试 33/33 通过）。[roles.test.tsx](../apps/web/test/roles.test.tsx) 验证 A04（保留角色及本人所属共享角色强制只读不可编辑/删除、存量 `app:*:read` 通配符覆盖说明、创建角色拦截保留标识 `super_admin`、普通管理员不可勾越权项、旧版本保存 409 冲突带 `requestId` 不覆盖新值）、A05（动态发布的 `suppliers` 自动出现在矩阵且默认全关、未授 `read` 时禁止开启 `ai_query`、先授 `read` 再授 `ai_query` 后 AI 只读问答能力预览实时切换为已授权）与 A08（授予/撤销 `export` 实时展示新增与移除差异并递增角色版本、创建/删除自定义角色及无权用户直访 `/system/roles` 零 `/api/system/*` 请求拦截） | 进入 M5-08（端到端 `pnpm run test:permissions`、CI、升级回退演练与人工恢复手册） |
| 2026-12-24 | M5-08 / A01–A10 全栈验收 | 工作区未提交 | `pnpm run check:contracts`、`build`、`typecheck`、`test`、`check:helm`、`go vet ./...`、`go build ./cmd/server`、`pnpm run test:permissions`（隔离 Docker Compose：PG 16 + preview-postgres + Redis 7.4 + Core + BFF + AI `rules` 模式 + Web Nginx） | **全部通过（A01–A10 87.4s，项目 `forma-m5-6dbb43780ed2`）**。脱敏证据摘要：A01（`preflight-m5` `already_upgraded`、`activeSuperAdmins=1`、`presetRoles=5`、重复初始化拒绝覆盖、`TestM5A01/A02` 3.59s 通过）；A02（`S1`/`S2` 并发撤权 `[200, 403]`、`req=56444d6e... / b4cf1b41...`，CLI 拒停最后超管）；A03（`PATCH` 偷渡 `422`、越权重置 `S1` `403` `req=401c3511...`、自改角色 `403`、审计 `0` 凭据泄露）；A04（自编共享角色 `403` `req=123fdfd1...`、复制 `super_admin` `422`、旧版保存 `409` `req=51b19fad...`）；A05（`suppliers` v1/v2 动态入目录，授权前 `403`，授 `read` 后行策略返回 1 条且手机号脱敏 `139****9999`）；A06（`S1` 要求提权并二次确认均仅返回人工引导 `req=f80e1f8a... / eaa0779f...`、DB 快照不变、0 提案）；A07（伪造 `users` 提案 `422` `req=c6257668...`、`TestM5DynamicPermissionsA05A07A08` 4.07s 与 `test_m5_ai_boundaries.py` 3/3 通过）；A08（`export_excel` `200` → 撤权后旧 Cookie `401`、重登 `403`）；A09（停用 `ai-orchestrator` 后纯管理账号 `200`、只读账号访问管理接口 `[403, 403]`、Web `/system/users` 与 `/system/roles` `[200, 200]`）；A10（`FORMA_ADMIN_WRITES_DISABLED=1` 写冻结 `503` `req=a93d0097...`、`pg_restore` 消除漂移角色 `drift=0`、审计 `104 -> 105` 保留、旧令牌持续 `401`）。实测同步修复两处真实缺陷：`CreateRole`/`UpdateRole` 空权限切片 SQL NULL 与 `validateIdentifier("data.resource")` 保留资源拦截遗漏。手册见 [m5-permissions-operations.md](./guides/m5-permissions-operations.md) | **P0（M5-01 至 M5-08）完成**。未验证环境单列：① 远端 GitHub Actions CI 工作流（待 push 后由 GitHub Runner 实跑）；② 真实外部大模型对话体验（需另行实测，不替代本确定性验收）；③ 本地旧调试容器需重建后生效。下一步可进入 P1（M5-09 数据策略编辑） |
| 2026-12-25 | M5-09 / 数据策略编辑与四端对账 | 工作区未提交 | `pnpm run gen:contracts`、`check:contracts`、`build`、`typecheck`、`test`；Go `go vet ./...`、`go build ./cmd/server`、`pnpm run test:policies`（隔离 PG 16 + Redis 7.4 全 15 个 Go 包实库集成）；Python `ruff check app tests` + `pytest -q` | **全部通过**（14 份 JSON Schema + 三端 proto 同步一致；Go 15/15 包 44s 通过，含 [policies_test.go](../services/core-engine/internal/adminsvc/policies_test.go) 与 [m5_09_reconciliation_test.go](../services/core-engine/internal/crud/m5_09_reconciliation_test.go) 验证不接受任意 SQL/非法运算符/未知动态变量/已停用字段/保留及自身角色编辑，且两轮策略更新后 `auth_version` 即时失效并在 CRUD、ChatBI、同步导出、真实 `customer-sync` 插件四端返回完全一致的行集合与脱敏结果；BFF 18/18 通过，含 [admin.test.ts](../apps/bff/test/admin.test.ts)；Web 35/35 通过，含 [role-policies.test.tsx](../apps/web/test/role-policies.test.tsx)；Python Ruff 0 错、218/218 通过，含 `system.policies` 仅引导声明与对话拦截）。未跑项：全栈容器脚本 `pnpm run test:permissions` 暂未重跑（P0 已验收，待 P1 收尾一并补全端到端用例） | 进入 M5-10（实际权限预览：权限来源、多角色合并、明文/脱敏变化与 AI 可用动作预览） |
| 2026-12-25 | M5-10 / 实际权限预览 | 工作区未提交 | `pnpm run gen:contracts`、`check:contracts`、`build`、`typecheck`、`pnpm --filter @forma-ai/bff test`、`pnpm --filter @forma-ai/web test`；Go `go vet ./...`、`go build ./cmd/server`、`pnpm run test:policies`（隔离 PG 16 + Redis 7.4 全 15 个 Go 包实库集成）；Python `ruff check app tests` + `pytest -q` | **全部通过**（三端 proto 同步一致；Go 15/15 包 51s 通过，[preview_test.go](../services/core-engine/internal/adminsvc/preview_test.go) 实库验证 3 角色叠加：权限来源与 `app:*` 通配符归属、字段脱敏与明文合并变化 `unmasked_by_merge`、OR 授权行组 + AND 限制行组与 `$current_user_id` 内存解析、停用账号阻断全部 AI 动作、AI 委托与缺权限调用方均拒访，且在真实 `forma_data.suppliers` 表存在哨兵记录且撤权场景下严格 `issuedTargetToken=false`、`queriedBusinessRows=false`、0 业务行泄露、0 `auth_version` 变更；BFF 19/19 通过；Web 37/37 通过，含 [effective-permissions.test.tsx](../apps/web/test/effective-permissions.test.tsx)；Python Ruff 0 错、218/218 通过，含 `system.effective_permissions` 仅引导声明与对话拦截）。未跑项：全栈容器脚本 `pnpm run test:permissions` 暂未重跑（待 M5-11 完成后统一补验） | 进入 M5-11（审计日志只读检索：时间、人员、角色、结果及请求 ID 过滤与只读界面） |
| 2026-12-25 | M5-11 / 审计日志只读检索与不可篡改 | 工作区未提交 | `pnpm run gen:contracts`、`check:contracts`、`build`、`typecheck`、`pnpm test`；Go `go vet ./...`、`go build ./cmd/server`、`pnpm run test:policies`（隔离 PG 16 + Redis 7.4 全 15 个 Go 包实库集成）；Python `ruff check app tests` + `pytest -q` | **全部通过**（三端契约与 14 份 JSON Schema 同步一致；Go 15/15 包 58s 通过，[audit_test.go](../services/core-engine/internal/adminsvc/audit_test.go) 实库验证 [0011_m5_audit_immutability.sql](../services/core-engine/migrations/0011_m5_audit_immutability.sql) 阻止 `forma_core` 及数据库所有者执行 `UPDATE`/`DELETE`，支持按时间范围、人员（UUID/邮箱/姓名）、角色 `roleCode`、结果（精确码及 `FAILED` 分组）与 `requestId` 检索并追踪 `beforePermissions`/`afterPermissions` 差异与 `PermissionDenied` 失败原因，无权用户及 AI 委托均返 `PermissionDenied`；BFF 20/20 通过，含 [admin.test.ts](../apps/bff/test/admin.test.ts) 验证 `DELETE`/`PATCH` 审计路由 404 及参数白名单 422；Web 39/39 通过，含 [audit-logs.test.tsx](../apps/web/test/audit-logs.test.tsx) 验证纯审计员直达 `/system/audit-logs` 查看前后差异与失败原因、无权用户直访拦截且 0 请求；Python Ruff 0 错、218/218 通过，含审计删改/查询对话仅引导拦截） | 扩展 [m5-permissions.mjs](../scripts/m5-permissions.mjs) 纳入 P1 全栈端到端验收 |
| 2026-12-25 | M5 P0+P1 全栈验收（A01–A10 + M5-09/10/11） | 工作区未提交 | `pnpm run test:permissions`（隔离 Docker Compose：PG 16 + preview-postgres + Redis 7.4 + Core + BFF + AI `rules` + Web Nginx，[m5-permissions.mjs](../scripts/m5-permissions.mjs)） | **全部通过（80.1s，项目 `forma-m5-173c424f6f93`）**。脱敏证据摘要：P0 A01–A10 全通过（含 Web `/system/users`、`/system/roles`、`/system/audit-logs` `[200, 200, 200]`、维护写冻结 `503` `req=9e7691fd...`、`pg_restore` 零漂移 `drift=0` 且保留审计 `134 -> 135` 与不可篡改触发器）；M5-09（SQL 偷渡/非法运算符/未知变量 `[422, 422, 422]`、策略保存 `req=ef8d0563...`、旧版冲突 `409`、旧会话即时失效 `401`、重登实时生效 `****9999`、对话篡改脱敏/审计仅人工引导、`TestM509PolicyEditCrossChannelReconciliation` 1.61s 四端对账通过）；M5-10（多角色合并预览 `req=4b2290e3...`、`issuedTargetToken=false`、`queriedBusinessRows=false`、`unmasked_by_merge`、行范围放宽提示、只读账号拒访 `403`）；M5-11（时间/人员/角色/结果/`req=ef8d0563...` 精准追踪差异、只读用户拒绝记录 `6` 条可查、`DELETE /api/system/audit-logs` `404`、数据库触发器阻断 `UPDATE/DELETE`）。同步修复全栈测试脚本 A10 重建 `bff` 后 `web` Nginx 缓存旧容器 IP 导致的就绪超时（补充 `nginx -s reload`） | **M5 P0（8/8）+ P1（3/3）全栈端到端验收收官**。未验证环境单列：① 远端 GitHub Actions CI Runner 实跑；② 外部真实大模型对话体验；P2（组织、岗位、SSO、多工作区）另行排期 |
