# Forma 实施路线图与验收台账

2026-12-17 最终实施定稿（v1.0） · [原始规格书](../ai_admin_architecture_spec.md) · [逐项批阅](./architecture/review.md) · [目标架构图与 ADR](./architecture/decisions.md) · [系统表](./architecture/system-tables.md) · [三层契约与接口](./protocols/schema-spec.md) · [联调指南](./guides/local-development.md)

**本版为正式实施定稿，ADR-001 至 ADR-010 均已拍板采纳。** 首批按 **M0-5（依赖锁定与镜像复现）→ M0-6（多语言契约治理与 CI）→ M1-0（提案与接口安全边界冻结）** 顺序完成本地验收，随后进入 **Go Core Engine（M1-1–M1-6）与 BFF/前端渲染器（M2）**，率先交付一个无需接入大模型即可完成建表、审批、自动渲染、CRUD 与配置回退的管理后台。四端连通与真实模型效果分别验收。

## 1. 产品范围与阶段出口

| 阶段 | 用户可完成的任务 | 验收关口 |
| --- | --- | --- |
| Phase 1 · M0–M2 元数据底座 | 管理员提交单表定义，预演后确认建表。业务人员在标准界面完成增删改查 | 两类资源共用渲染器。无权访问、过期审批、事务失败、并发确认与配置回退均通过。断开 AI 不影响业务 |
| Phase 2 · M3 产品 MVP | 用户对话建表并人工确认，在对话中临时统计，随后给页面增加可重复使用的 Excel 导出按钮 | [客户管理剧本](../examples/demos/customer-crm-walkthrough.md)全程通过。问答不创建页面，按钮跨会话保留，列表、问答与导出权限一致 |
| Phase 3 · M4 扩展与生产准备 | 管理员微调视图和细粒度权限，处理大导出，安装受控插件 | 任务可重试且不可越权下载，插件隔离通过，完成部署、升级、备份与恢复演练 |

内测按单租户和合成数据规划。MVP 包含单表九种基础类型、索引、唯一约束、可空加列、安全停用列、默认视图、内置 CRUD、只读单表统计和有界 XLSX。字段级策略编辑器、复杂异步导出与扩展放在 M4。存量表纳管、跨表推理、多工作区、SSO、定时报表、物理清理、插件市场和 CLI 发行另行排期。

### 贯穿各阶段的规则

- 今后新增或修改菜单、模块、按钮、插件和数据操作时，必须按 [M5 用户与权限管理开发进度表](./m5-user-permissions.md) 第 3 节声明 AI 使用方式、授权范围及拒绝行为，同步验收页面、接口和 AI。未声明的能力禁止 AI 调用。
- **AI 不得直接或间接更改管理员权限，尤其是超级管理员权限。** 对话确认、业务提案审批、插件、回退和任务均不能代替有权真人在独立管理流程中的操作。账号和授权写入不向 AI 开放。
- AI 和配置器仅能提交提案。Go 负责规范化、隔离预演、风险与差异计算。人通过可信界面明确批准后才允许应用。回退也走同一流程。
- 即时查询只产生对话结果。需要长期保留的功能通过版本化 View 或 Action 配置发布。标准引擎拒绝任意源码、CSS、脚本和未启用处理器。
- 身份、空间和权限由服务端复核。所有变更可追溯到用户、请求、审批结果和版本。默认拒绝未授权能力。技术说明归档 `docs/`，样例和演示归档 `examples/`。
- 原稿中 M3 的完整用户体验保留为 MVP 出口。ADR-008 至 ADR-010 已正式采纳定稿，以下任务按该方案拆解执行；M0-5 已完成 Compose 中的数据库凭据分离，M3 接入受限委托。

## 2. 实施看板

`[x]` 已核实，`[-]` 部分具备或待补验，`[ ]` 待实施。保留原任务编号，新增拆分项单独编号。每个任务完成时附提交号、环境、命令与验收证据。前置项按交付依赖列出，允许先用固定样例开发界面。

### M0 · 可复现的工程基线

| 状态 | ID | 责任与交付 | 前置 | 完成标准 |
| --- | --- | --- | --- | --- |
| [x] | M0-1 | 工程 · Monorepo 目录与索引 | 无 | 四个应用或服务入口、三个共享包、contracts、deploy、docs 和 examples 可定位 |
| [x] | M0-2 | 平台 · Compose 与初始化 | M0-1 | 两种配置解析、空卷初始化、角色授权、Redis、六服务联合冷启动和重启均通过 |
| [-] | M0-3 | 工程 · Makefile、pnpm 与生成脚本 | M0-1 | 已有脚本及 Go 桩。待 M0-5、M0-6 证明全包构建、干净再生成和 CI 可复现 |
| [x] | M0-4 | 架构 · 文档与客户静态快照 | M0-1 | ADR、协议、开发指南和三层 JSON 齐全，样例校验通过 |
| [x] | M0-5 | 工程 · 锁定依赖和镜像 | M0-1 | Go 声明 grpc/protobuf 并提交 go.sum，全包 build/test 通过。提交 uv.lock，Node 镜像复制锁文件并冻结安装，验证 BFF 运行依赖。分离初始化账户与运行账户，核对环境变量来源 |
| [x] | M0-6 | 契约 · 多语言生成与 CI | M0-1 | 固定 Buf 与插件版本，产出 Go、TS、Python 客户端。再生成覆盖 JSON、Proto 全文件集，增删文件可被发现，破坏性变更检查生效。占位测试单独标注 |

### M1 · Go 核心引擎

| 状态 | ID | 责任与交付 | 前置 | 完成标准 |
| --- | --- | --- | --- | --- |
| [x] | M1-0 | 契约 · 冻结首批接口 | M0-4 | 按[协议](./protocols/schema-spec.md)拆分提案输入和结果，完成登录、预演结果读取、审批摘要、回退提案契约。三端同一组正反例通过 |
| [x] | M1-1 | Go / 数据库 · 服务装配与迁移 | M0-5、M0-2 的基础设施验证 | pgx、gRPC、Redis、迁移执行器就绪。空库及已有卷升级通过，补齐关联表空间约束。区分进程存活和依赖就绪，支持优雅停机 |
| [x] | M1-2 | Go · 用户、RBAC、审计 | M1-0、M1-1 | [初始化管理员、JWT 签发与校验、禁用账户、表和动作授权、审计](./guides/core-auth.md)。敏感字段默认拒绝。服务身份与用户身份分别验证。无权用户及 AI 委托不得审批 |
| [x] | M1-3 | Go · [Registry 与校验](./protocols/schema-spec.md#registry-读取流程) | M1-2、M0-6 | 启动时预编译 Draft 7，独立复核语义，按权限返回目录。缓存按空间、资源和版本区分，Redis 故障或权限撤销时无陈旧授权 |
| [x] | M1-4 | Go · [提案、预演、DDL 与回退](./protocols/schema-spec.md#提案执行流程) | M1-3 | 先建表和自动推导，再加列、停用、更新视图与动作。按[事务设计](./architecture/system-tables.md)验证拒绝、过期、重复、并发、锁超时和失败原子性。回退生成新版本 |
| [x] | M1-5 | Go · [动态 CRUD](./protocols/schema-spec.md#动态记录接口) | M1-3、M1-4 | 白名单字段、参数化值、约束、稳定分页、排序、过滤和记录软删除。重复手机号与并发编辑返回冲突，停用列不可读写 |
| [x] | M1-6 | 测试 · [Go 集成验收](../examples/demos/customer-core/) | M1-4、M1-5 | 在真实 PG 用客户定义依次提交、人工确认、CRUD、停用可选字段、继续写入、恢复。保留版本、审计和失败前后断言，归档接口示例 |

### M2 · BFF 与 React 渲染器

| 状态 | ID | 责任与交付 | 前置 | 完成标准 |
| --- | --- | --- | --- | --- |
| [x] | M2-1 | BFF · [REST、认证和错误映射](./guides/bff-rest.md) | M1-2、M1-5 | Hono 校验输入，绑定安全会话，限制来源，保护写请求，向 Go 传递身份与 requestId。登录、目录、提案、确认、回退、CRUD 可联调 |
| [x] | M2-2 | UI · [固定设计组件](./guides/ui-components.md) | M0-4 | Shadcn/ui 封装表格、筛选、表单、工具栏、徽标和确认框。测试加载、空态、错误、键盘操作与未知控件拒绝 |
| [x] | M2-3 | Web · [元数据引擎及人工提案页](./guides/web-workspace.md) | M2-1、M2-2 | 管理员导入 Data 草稿，预览三层变化、SQL、风险和版本后批准或驳回。菜单按授权刷新，TanStack Table、React Hook Form 和动作随版本更新 |
| [x] | M2-4 | 测试 · [双资源验收](../examples/demos/dual-resource/) | M1-6、M2-3 | 补充[订单样例与渲染说明](../examples/schemas/order/)。断开模型后完成两资源操作，切换只读用户验证前后端一致，无客户或订单特判 |

### M3 · AI 对话、ChatBI 与持久导出

| 状态 | ID | 责任与交付 | 前置 | 完成标准 |
| --- | --- | --- | --- | --- |
| [x] | M3-1 | Python / Go · [会话、目录与路由](../examples/demos/ai-routing/) | M1-3、M0-6 | Pydantic 契约适配、会话归属与清理、受限委托生效。冻结至少 20 条查询、变更、歧义及拒绝用例。先用确定性 Stub 或规则做本地回归，真实模型评测通过 M3-1a 选择模型，分别记录预期和逐条结果。歧义需澄清，越权执行为 0 |
| [x] | M3-1a | Web / BFF / Go / Python · [后台多模型配置与 OpenAI 兼容网关](./guides/model-settings.md) | M1-2、M2-3 | 管理员通过「系统管理 → 模型配置」保存至少两个模型，测试连接并切换默认模型。下一次请求使用新模型，无需修改配置文件或重启服务。重启后配置和选择仍保留 |
| [x] | M3-2 | Python · [结构化生成](./guides/generation.md) | M1-4、M3-1 | 新建仅生成 Data，修改仅 Patch。结构、跨层引用、Core 预演逐级校验。最多额外修复 3 次，耗尽后请求澄清，不保存无效提案 |
| [x] | M3-3 | Python / Go · [只读问答](./guides/chatbi.md) | M1-5、M3-1 | 单表计划经 Go 校验编译，事务只读，查询上限 5 秒、500 行。语义错误最多额外纠正 2 次，权限错误立即终止。表格、指标和柱状图与固定数据对账 |
| [x] | M3-4 | Python / Go / BFF · [同步 XLSX](./guides/sync-export.md) | M1-5、M2-1 | 授权并固化动作，按当前筛选和允许列顺序写入中文表头，文本按字面量处理。建议上限 5000 行，超限提示缩小筛选，禁止静默截断。验证空集、边界值、取消与清理 |
| [x] | M3-5 | Web / BFF · [Copilot](./guides/copilot.md) | M2-3、M3-2、M3-3、M3-4 | SSE 显示文本、工具状态、问答卡和可信提案，复用 M2 审批页组件。断流可查结果，取消释放上游资源，重连不重复提交 |
| [x] | M3-6 | 产品 / 测试 · [完整 MVP 验收](../examples/demos/mvp-acceptance/) | M2-4、M3-1a、M3-5 | 固定模型响应回归和真实模型试跑分开记录。通过[演示剧本](../examples/demos/customer-crm-walkthrough.md)，保存版本差异、问答对账、XLSX 校验、操作手册和失败记录 |

#### M3-1a 后台模型配置与验收

- **管理入口**。管理员可新增、编辑、启停和删除多条配置。每条包含显示名称、OpenAI 兼容接口地址（Base URL）、模型 ID、API Key、超时和重试次数。同一接口可配置多个模型 ID，也可接入不同服务商。
- **调用方式**。工作区可指定一个已启用的默认模型，供意图路由、结构化生成和只读问答共用。Python 网关通过授权的服务端接口读取生效配置。停用或删除默认模型前须改选或明确清空默认项。未配置或调用失败时提示 AI 不可用，普通 CRUD 继续运行，禁止自动切到 Stub。
- **权限与密钥**。服务端校验管理员权限并审计配置变更和连接测试。API Key 加密保存，主密钥与数据库分开管理。后台仅显示掩码并允许替换，响应、日志和审计记录不得泄露明文。测试连接和正式调用使用相同的出站地址限制。
- **验收证据**。依次选用模型 A 和 B，核对网关实际请求的接口地址和模型 ID。验证非管理员无法读取或修改配置、无效密钥报错已脱敏。真实评测复用 M3-1 的同一组用例，记录配置 ID、模型 ID、版本和逐条结果。没有可用凭据时标记真实评测未运行。

### M4 · 扩展、权限与生产准备

| 状态 | ID | 责任与交付 | 前置 | 完成标准 |
| --- | --- | --- | --- | --- |
| [x] | M4-1 | Web · [可视化配置器](./guides/visual-configurator.md) | M2-4 | 扩展受限 Patch，支持列顺序、显隐与控件映射，保存经预览审批并可回退 |
| [x] | M4-2 | Go · [字段、行策略与双人审批](./guides/policies-and-approval.md) | M3-6 | 字段读写、脱敏及行过滤覆盖 CRUD、问答、导出、插件。双人模式拒绝自批，角色变化后旧授权失效 |
| [x] | M4-3 | SDK / Go · [后端插件](./guides/backend-plugins.md) | M4-2 | 版本清单、配置校验、Webhook 出站限制、隔离 Worker、超时、停用与审计生效。归档可运行样例 |
| [x] | M4-4 | Web · [自定义视图沙箱](./guides/view-sandbox.md) | M4-3 | 独立源 iframe、CSP 与受限消息通道通过隔离测试。宿主凭据不可见，插件故障不阻断标准页 |
| [x] | M4-5 | 平台 · [发布验收](./guides/production-deployment.md) | M4-1 至 M4-4、M4-6 | Helm 模板和测试部署通过。演练迁移、回退、备份恢复、密钥轮换、告警与降级。归档生产部署和插件开发指南 |
| [x] | M4-6 | Python / Go · [异步导出](./guides/async-export.md) | M3-4、M4-2 | 按资源限制切换异步任务。验证队列重复投递、进程中断、重试上限、权限撤销、文件过期与清理。复杂格式用模板白名单 |

### M5 · 后台用户与权限管理

执行 [M5 开发进度表](./m5-user-permissions.md)，从 M5-01 开始。任务状态、前置依赖、验收用例及执行证据统一在该表维护。

### M6 · AI 助手会话管理与上下文

按 [M6 开发进度表](./m6-copilot-sessions.md) 从 M6-01 开始。新建会话保留旧记录并隔离上下文。恢复、检索、续聊和提案回放均按当前权限复核，遵守 M5 管理员保护规则。开发进度和验收证据统一维护在该表。

### M7 · Go 大模型网关与 AI 推理性能优化

**已全部收官（P0 4/4、P1 6/6、P2 2/2，共 12/12）**，详细台账与证据归档于 [M7 开发进度表](./m7-model-gateway.md)。已完成三端脱敏埋点（M7-01）、A/B/C 同构压测与 30 分钟长稳（50c P95 `1040.9 → 531.8 → 515.4 ms`，100c P95 `1923.0 → 582.8 → 524.9 ms`，179,698 次长稳 0 失败 0 泄漏）、独立路由快路径与纯文本流式开关（M7-04）、Go `ModelGatewayService` 密钥零外泄隔离与四维治理（M7-05–M7-10）、显式多模型分工/SWRR 平滑加权分流（M7-11）以及 Redis 多副本原子配额协调、独立 `core-engine model-gateway` 评估与故障恢复演练（M7-12）。

## 3. 放行与风险控制

1. **开始联调**前先用干净检出验证依赖、生成产物和两种 Compose 配置。M1 可用基础设施模式开发，M0 全栈启动问题最迟在 Phase 1 验收前关闭。
2. **开放写入**前验证预演失败不留业务表、确认摘要一致、DDL 锁等待上限 3 秒、单条语句上限 15 秒。接入请求总截止时间。超限提示稍后重试，不自动执行高风险操作。
3. **开放模型**前验证最小数据范围和成本预算。模型不可用时保留普通 CRUD。记录意图正确率、首次校验通过率、修复次数、延迟、消耗与错误类别，按模型版本比较。
4. **进入生产**前按目标并发和数据量实测延迟、内存与恢复时间。团队容量、数据留存、恢复点与恢复时间目标需在发布计划中量化，未完成恢复演练不得宣布生产就绪。

## 4. 验证台账

| 日期 | 证据 | 结论与范围 |
| --- | --- | --- |
| 2026-12-17 原稿记录 | pnpm 生成、构建、类型检查、测试、样例，Buf lint/generate，Go 入口构建，Compose config | 原稿记录 Web 868 ms、共享包 ESM 34–47 ms、Go 约 5.7 MB。保留为历史数据，未记录完整基准条件 |
| 2026-12-17 本次复核 | Node 24.19.0 调用工作区 tsx 和 tsc | Schema 测试 4/4、customer 静态样例 6 字段 4 动作、5 个工程类型检查通过。其余工程的占位测试不计入功能覆盖 |
| 2026-12-17 本次复核 | Buf lint，Compose 默认与 full 配置解析 | 均通过。未启动容器、未执行数据库迁移或 Python 运行时联调 |
| 2026-12-17 本次复核 | Go 1.24.5，`go build -mod=readonly ./cmd/server` 与 `go test -mod=readonly ./...` | 入口构建通过。全包测试在生成桩加载阶段失败，缺 `google.golang.org/grpc` 与 `google.golang.org/protobuf`。跟踪 M0-5 |
| 2026-12-17 定稿环境核验 | Node v22.23.5、uv 0.13.17、CPython 3.12.16（uv 托管）/ 3.12.5、Go 1.24.5、Buf 1.47.2、Docker 28.3.2 | Node 22 与 Python 3.12 / uv 均达标；检出全局 `pnpm` 为 `8.6.7`（需升级至 `10.17.0` 以匹配 `packageManager` 与 lockfile v9），且 PATH 中残留损坏的 `C:\Python27\python.exe` |
| 2026-12-17 M0-5 | Go 1.24.5 mod verify、build/test ./...，uv 0.13.17 lock --check，Compose full build | 通过。四个应用镜像可构建，BFF 生产镜像内依赖导入与 /healthz 成功。采用项目内 pnpm 10.17.0，未更改全局安装 |
| 2026-12-17 M0-5 数据库 | node scripts/check-compose.mjs，隔离 pgvector/pgvector:pg16 空卷执行两个初始化脚本 | Core 非超级用户且无建角色权限，建表写入成功。只读角色能读取新表，不能写入或访问 forma_sys，默认只读事务开启。未改动已有卷 |
| 2026-12-17 M0-6 | Node 22、Buf 1.47.2、pnpm run check:contracts、build、typecheck、test、validate:examples | 9 份 JSON Schema 与三端桩再生成一致。文件增删改测试通过，临时 Proto 删除 Login 被 buf breaking 拦截。CI 文件已落盘，未在 GitHub 上运行 |
| 2026-12-17 M1-0 | Go 全包测试、TS Schema 34/34、Python 3.12 pytest 31/31 | 三端共同通过 30 条提案与登录用例。直接回退 RPC 已移除，结果字段不可作为提交输入。尚未接入实际审批执行 |
| 2026-12-17 M1-1 | Go 1.24.5，go vet ./...、go test -count=1 -mod=readonly ./...，PostgreSQL 16 | 空库并发迁移、旧版 0001 回填、重复运行、校验和异常、结构偏差与跨空间冲突回滚通过。gRPC Health 订阅与有界停机通过。业务 RPC 待接入 |
| 2026-12-17 M0-2 / M1-1 | Docker 28.3.2，Compose full，Redis 7.4 | 空卷启动、旧卷升级、六服务停启通过。迁移独立执行成功，Web、BFF、Python、Core HTTP 返回 200。分别停止 Redis 与 PG 时存活 200、就绪 503，恢复后就绪 200。SIGTERM 正常退出 |
| 2026-12-21 M1-2 | 基线 `9e6bcbd`，Go 1.24.5，`go vet ./...`、`go test -count=1 -mod=readonly ./...`，设置 FORMA_TEST_ADMIN_URL 后复测 migrations、platform、gateway | PostgreSQL 16 隔离库实测通过。撤权即时生效，账户重新启用后旧令牌仍失效。无权用户及 AI 无法审批。审计不含密码或令牌，审计写入失败时账户变更回滚 |
| 2026-12-21 M1-2 联调 | Docker Compose、Redis 7.4、Python gRPC，`python -m pytest -q tests/core_auth_smoke.py` | 初始化、登录、验签、表权限、敏感字段拒绝、提案委托、AI 审批拒绝、禁用和启用共 9 条审计记录。仅验证审批入口鉴权，审批执行留到 M1-4 |
| 2026-12-21 M1-2 契约 | Node 24.19.0、`node scripts/contracts.mjs --check`、pnpm typecheck / test、Python pytest | 9 份 JSON Schema 与 Go、TS、Python 生成代码一致。5 个工程类型检查通过，TS Schema 34/34，Python 常规测试 31/31，跨语言联调 1/1 |
| 2026-12-21 M1-3 | 基线 `9e6bcbd`，Go 1.24.5，`go mod verify`、`go build -mod=readonly ./...`、`go vet ./...`、`go test -count=1 -mod=readonly ./...` | 三层 Draft 7 随二进制嵌入，启动期编译、客户样例、默认值、错误路径、跨层语义与授权裁剪通过。已增加 Registry 集成测试和 Python 客户端空目录检查 |
| 2026-12-21 M1-3 联调 | Docker Compose，PostgreSQL 16、Redis 7.4，`TestRegistryIntegration` 和 Python → Go gRPC | 验证跨空间拒绝、AI 只读、原令牌撤权、缓存命中与篡改修复、版本隔离和损坏快照拒绝。停掉 Redis 后将客户样例从第 1 版升至第 2 版并撤销手机号权限，原令牌读到第 2 版且不含手机号。撤销表权限后目录为空，详情返回 PERMISSION_DENIED |
| 2026-12-21 M1-4 | 基线 `9e6bcbd`，Go 1.24.5、PostgreSQL 16、Redis 7.4，设置 `FORMA_TEST_ADMIN_URL` 和 `FORMA_TEST_REDIS_ADDR`，执行 `go build -mod=readonly ./...`、`go vet -mod=readonly ./...`、`go test -mod=readonly -count=1 -v ./...` | 全包通过。[提案集成测试](../services/core-engine/internal/proposal/integration_test.go)验证预演失败、拒绝、过期、幂等、并发确认与驳回、等锁期间撤权、3 秒锁超时、15 秒语句超时、审计失败回滚和结构漂移。客户表依次建表、加列、更新视图、停用字段和动作，再将第 3 版配置发布为第 5 版，两条业务记录和原字段值保留 |
| 2026-12-21 M1-4 联调 | `node scripts/check-compose.mjs`、Docker Compose 空卷、独立预演实例、Python 3.12，`python -m pytest -q` 和 `python -m pytest -q tests/core_auth_smoke.py` | 配置检查通过，常规测试 31/31，Python → Go gRPC 联调 1/1。AI 委托提交后拿不到 SQL，AI 审批被拒，人工确认后可读第 1 版、默认排序和三个基础动作 |
| 2026-12-21 M1-5 | 基线 `9e6bcbd`，Go 1.24.5、PostgreSQL 16、Redis 7.4，设置测试库与 Redis 后执行 `go build -mod=readonly ./...`、`go vet -mod=readonly ./...`、`go test -mod=readonly -count=1 -v ./...` 和 `go test -mod=readonly -count=3 ./internal/crud` | 全包通过。[CRUD 集成用例](../services/core-engine/internal/crud/integration_test.go)验证客户建表、唯一键、软删除保留号码、稳定分页、停用列、撤权和只写权限。并发修改同一行仅一次成功。精确小数、范围筛选与审计失败回滚通过 |
| 2026-12-21 M1-5 联调 | `node scripts/contracts.mjs --check`、BFF `tsc --noEmit`、Schema 测试、Python 3.12 pytest、Docker Compose 空卷 `python -m pytest -q tests/core_auth_smoke.py` | 三端生成一致，BFF 类型检查、TS 34/34、Python 31/31、gRPC 联调 1/1 通过。Python 调用建表、新增、列表、更新、旧行版本冲突与软删除。AI 委托读取记录被拒绝 |
| 2026-12-21 M1-6 | 基线 `9e6bcbd`，Go 1.24.5、PostgreSQL 16，`go test -mod=readonly -count=3 -v -run '^TestCustomerLifecycle$' ./internal/crud`。设置测试库和 Redis 后，`go build -mod=readonly ./...`、`go vet -mod=readonly ./...`、`go test -mod=readonly -count=1 -v ./...` 通过 | [客户流程](../services/core-engine/internal/crud/customer_lifecycle_test.go)连续三轮通过。第 1 版人工确认建表并完成 CRUD，第 2 版停用公司字段后新增丙，第 3 版恢复第 1 版配置，甲的公司值保留、丙可补填、乙仍软删除。重复号码、停用字段写入和筛选、回退发布失败均有前后状态与审计断言。原两版历史未改写。[接口示例](../examples/demos/customer-core/)已归档 |
| 2026-12-22 M2-1 | 基线 `dfc8170`，Windows、Node 24.19.0、pnpm 10.17.0、Docker Compose、PostgreSQL 16。分别执行 `pnpm --filter @forma-ai/bff` 的 `typecheck`、`test`、`build`、`test:customer` 及 `node scripts/check-compose.mjs` | [BFF 测试](../apps/bff/test/app.test.ts) 7/7 通过，覆盖会话、来源、CSRF、身份和请求 ID、输入校验、错误映射与取消。默认管理员写手机号返回 403。显式授权后，[客户 REST 联调](../apps/bff/test/customer-smoke.ts)两轮从空库跑通登录、建表、驳回、CRUD、重复和版本冲突、字段停用与回退，目录版本依次为 1、2、3，原公司值保留 |
| 2026-12-22 M2-2 | 基线 `dfc8170`，含本地 M2-1 改动。Windows、Node 24.19.0、pnpm 10.17.0。执行 `pnpm install --offline --frozen-lockfile --filter @forma-ai/web...` 及工作区 `build`、`typecheck`、`test`、`validate:examples` | [UI 交互测试](../packages/ui/test/ui.test.tsx) 10/10 通过，覆盖状态切换、键盘、焦点、白名单与异步确认。无头 Chrome 验证[本地客户预览](../apps/web/src/CustomerPreview.tsx)的筛选、分页、增删改、错误重试和 390 像素窄屏布局。Web 构建 1.84 秒，JS 合计 gzip 99.49 kB，CSS gzip 5.79 kB。Web 和 SDK 占位测试不计入覆盖，未接真实后端 |
| 2026-12-22 M2-3 | 基线 `dfc8170`，含本地 M2-1、M2-2 改动。Windows、Node 24.19.0、pnpm 10.17.0。执行 `pnpm install --offline --frozen-lockfile --filter @forma-ai/web...` 及工作区 `build`、`typecheck`、`test`、`validate:examples` | [Web 测试](../apps/web/test/) 14/14 通过，覆盖授权刷新、版本错配、未知控件、提案确认、驳回、过期、回退、表格和表单。UI 10/10、BFF 7/7 通过，SDK 占位测试不计入覆盖。Web 构建 2.08 秒，首页 JS 合计 gzip 116.38 kB，CSS gzip 7.43 kB |
| 2026-12-22 M2-3 联调 | 无头 Chrome、Web 生产构建、BFF、Docker Compose 独立 Go Core、PostgreSQL 16 和 Redis，按[工作区指南](./guides/web-workspace.md)验证客户流程 | 两轮空库跑通登录、文件导入、审批建表、记录新增和编辑、刷新会话、驳回、v2 停用公司字段、回退发布 v3、原值恢复、删除和退出。验证 390 像素视口。真实只读账号和第二资源留给 M2-4 |
| 2026-12-22 M2-4 | 基线 `dfc8170`，含本地 M2-1 至 M2-3 改动。Windows、Node 24.19.0、pnpm 10.17.0，执行 `pnpm install --offline --frozen-lockfile`、工作区 `build`、`typecheck`、`test`、`validate:examples` 和 `node scripts/check-compose.mjs` | 构建、类型检查、Compose 和两套样例通过。Web 15/15、UI 10/10、BFF 7/7、Schema 34/34、契约文件检查 1/1，SDK 占位测试不计入。[双资源回归](../apps/web/test/dual-resource.test.tsx)验证切换后筛选与表单隔离，权限收窄后清除旧数据和动作 |
| 2026-12-22 M2-4 联调 | 执行 [`pnpm run test:dual`](../examples/demos/dual-resource/) ，无头 Chrome、Docker Compose、Nginx、BFF、Go Core、PostgreSQL 16 和 Redis。AI 服务未启动 | 两资源从 Data 导入、审批到 CRUD 均通过。订单 View 和 Action 与静态样例一致，金额、日期、状态筛选及排序通过。重复单号返回 409，负金额返回 422。切换真实只读账号后，客户手机号与两个资源的写动作不可见。6 次直接写入均返回 403 并通过请求 ID 匹配到拒绝审计，记录和行版本未变 |
| 2026-12-23 M3-1 | 基线 `0ad103c`，Windows、Python 3.12.16。执行 `node scripts/contracts.mjs --check`、BFF 类型检查、Compose 配置检查、uv 锁文件检查、Ruff 和 pytest | 三端生成一致，Python 103/103 通过。Pydantic 复用共享契约。HTTP Stub 验证 OpenAI 兼容地址与模型切换、无效响应和不可用时禁止自动降级 |
| 2026-12-23 M3-1 联调 | 两轮运行 `pnpm run test:routing`，隔离 Docker Compose、Go Core、PostgreSQL 16、Redis 和本地 FastAPI TestClient | Go 全包通过，会话归属、并发、撤权、过期和清理通过。Python 联调 31/31，[冻结用例与逐条结果](../examples/demos/ai-routing/) 30/30。第二轮核对数据库摘要和拒绝审计，7 条歧义均澄清，10 条拒绝均命中，4 次越权 RPC 均被拒，越权执行 0 |
| 2026-12-23 M3-1a | 基线 `0ad103c` 加 M3 工作区改动，Windows、Docker Compose、Python 3.12、PostgreSQL 16、Redis 和无头 Chrome。执行契约一致性、Compose 检查、类型检查、Ruff、pytest 和 `pnpm run test:models` | Go 全包、Web 18/18、BFF 11/11、Python 106/106、路由联调 31/31 通过。[浏览器联调](../scripts/model-browser.mjs)保存两个配置、测试连接、替换密钥、切换默认、重启 Core、清空、启停和删除。只读用户读写和测试均被拒绝，错误脱敏、日志及审计检查通过 |
| 2026-12-23 M3-1a 切换证据 | 本地模拟接口 `http://127.0.0.1:18765`，逐次核对路径和请求体的模型 ID | 选择 a 后请求 `/a/v1/chat/completions`，切换 b 后立即请求 `/b/v1/chat/completions`，Core 重启后仍为 b。b 配置 ID `3dbcc2fa-150c-4643-a716-a6cd0820800a`，版本 2。首次复验因重启后临时 gRPC 端口变化失败，脚本改为每次读取当前端口后全程通过。清空默认后返回 503，无额外出站请求 |
| 2026-12-23 M3-1a 旧卷升级 | 本地原有 Compose 项目首次启动复用旧迁移容器，Core 不健康，检查发现缺少会话与模型表。显式构建并重建迁移及应用容器，保留 PostgreSQL 和 Redis | 迁移退出码 0，确认 `sys_ai_sessions` 和 `sys_models` 均存在，Core 健康，Web 首页与 Python 健康接口均返回 200。已更新[本地升级排查](./guides/local-debug.md) |
| 2026-12-23 M3-1a 真实路由 | `pnpm run eval:routing`，默认 Gemini 配置版本 4，测试账号和样例表，禁用自动重试 | [逐条结果](../examples/demos/ai-routing/gemini-20261223.md)首次尝试 27/30，Q07、C01、C03 遇到 503，分批补测后 30/30。13 条由模型判定，17 条由本地规则澄清或拒绝。成功响应上报 4252 tokens |
| 2026-12-23 M3-2 | 基线 `0ad103c` 加工作区改动。三端契约一致、BFF 类型检查、Ruff、Python 169/169、Go 全包和 `pnpm run test:generation` 通过 | 首轮并行测试库因时间戳重名，另有鉴权用例超时。换用随机库名、降低并行度后全包通过。固定响应依次触发结构、跨层、Core 拒绝，第 4 次成功。修复耗尽后澄清。核对重复提交、撤权、过期序号和无效提案不落库 |
| 2026-12-23 M3-2 真实生成 | `pnpm run eval:generation`，与路由实测相同的 Gemini 配置，独立 Docker 项目和预演库 | [两条生成结果](./guides/generation.md)首次均通过。新建供应商 Data 和新增客户渠道字段 Patch 分别耗时 2719 和 3531 毫秒，上报 597 和 711 tokens。仅在隔离库保存两份 pending 提案，未审批，未改变业务表和发布版本 |
| 2026-12-23 M3-2 回归与部署 | `pnpm run test:models` 及本地开发环境 Core、Python 镜像更新 | Go 全包、路由联调 31/31、浏览器模型切换与权限回归通过。Core 健康，Web 和 AI 健康检查返回 200。OpenAPI 已包含 generate，已选 Gemini 配置仍为第 4 版 |
| 2026-12-23 M3-3 | 基线 `0ad103c` 加工作区改动，Windows、Node 22.23.5、Go 1.24.5、Python 3.12。执行 `node scripts/contracts.mjs --check`、`pnpm run build`、`typecheck`、`test`、`validate:examples`、`node scripts/check-compose.mjs`、Ruff 与 Python 常规单测 | 三端契约一致，工作区构建、类型检查、单测（含 Web 18/18）、样例与 Compose 校验通过。Ruff 0 错误，Python 常规测试 188/188 通过。`QueryService` 与 `query` 委托边界、计划编译、权限优先于语义检查及展示卡单测通过 |
| 2026-12-23 M3-3 联调 | 执行 `pnpm run test:chatbi` 与 `pnpm run test:routing`，隔离 Docker Compose、Go Core、PostgreSQL 16（含 `forma_readonly`）、Redis 和 FastAPI TestClient | Go 全包集成测试通过（含 `internal/readquery` 验证 `forma_readonly` 只读与隔离、500 行截断、超时、撤权与审计）。[ChatBI 联调](./guides/chatbi.md)对账通过：柱状图（2 次语义修复后第 3 次成功，排除软删除行，枚举中文标签正确）、指标卡（已付款订单 2 笔、总额 `2000.75`）、表格明细；3 次语义耗尽返 `clarify`；只读账号访问未授权 `phone` 首轮即返 403 且 0 次重试并命中审计；零提案和版本变更。M3-1 路由回归 31/31 通过。真实模型 `eval:chatbi` 尚未运行 |
| 2026-12-23 M3-4 | 基线 `0ad103c` 加工作区改动，Windows、Node 22.23.5、Go 1.24.5、Python 3.12。执行 `node scripts/contracts.mjs --check`、`pnpm run build`、`typecheck`、`test`、`validate:examples`、`node scripts/check-compose.mjs`、Ruff 与 Python 常规单测 | 三端契约一致，构建与类型检查通过。Web 19/19、BFF 12/12、UI 10/10、Schema 34/34、契约文件检查 1/1，Ruff 0 错误，Python 常规测试 194/194 通过（0 警告）。覆盖导出委托绑定、公式样式字面量单元格、0/5000/5001 边界、中途取消与临时文件清理及 Web 工具栏导出按钮 |
| 2026-12-23 M3-4 联调 | 执行 `pnpm run test:export`，隔离 Docker Compose 启动 `postgres`、`redis`、`core-engine`、`ai-orchestrator` 与 `bff`，运行 Go 全包集成测试与 [export_smoke.py](../services/ai-orchestrator/tests/export_smoke.py) | Go 全包集成测试通过（含 `internal/exportsvc` 验证只读事务、委托篡改拒绝、逐列权限拒绝、5000/5001 边界与中途取消）。BFF → Python → Go Core 端到端通过：审批固化 `export_excel` / `export_orders`、按筛选导出（排除软删除行，5 列中文表头顺序匹配，`=SUM(A1:A2)` 保持 `inlineStr` 无 `<f>` 公式节点）、0 行仅表头、5000 行完整同步文件、5001 行返 `422 EXPORT_LIMIT_EXCEEDED`、无权/缺敏感列权限返 403 且审计落库、容器临时目录 0 文件残留 |
| 2026-12-23 M3-5 | 基线 `0ad103c` 加工作区改动，Windows、Node 22.23.5、pnpm 10.17.0。执行工作区 `build`、`typecheck`、`test` 与 Ruff | 全包构建与类型检查通过。Web 21/21（含 [copilot.test.tsx](../apps/web/test/copilot.test.tsx)）、BFF 13/13（含 Copilot SSE、可信提案读取、同键回放幂等、409 冲突、断流查询与取消中止上游）、UI 10/10、Schema 34/34、Ruff 0 错误。Web 生产构建 `CopilotPanel` 独立分包 gzip 5.91 kB，`ProposalReview` 共享分包 gzip 2.88 kB |
| 2026-12-23 M3-5 联调 | 执行 `pnpm run test:copilot`，隔离 Docker Compose 启动全部 6 个服务（`postgres`、`preview-postgres`、`redis`、`core-engine`、`ai-orchestrator`、`bff`、`web` Nginx）+ 无头 Chrome | Go 全包集成测试通过。[浏览器 E2E](../scripts/copilot-browser.mjs) 全程通过：经 Nginx + BFF SSE 展示只读统计柱状图（`已成交`、`潜在客户`，零提案）；对话生成挂载导出按钮提案并在复用 `ProposalReview` 中人工确认升至 v2，切回客户页可见“导出 Excel”按钮；同 `Idempotency-Key` 重连回放 0 次额外模型调用且 `GET /turns/:key` 可查回完整结果；只读账号可查询、变更被拒且零提案 |
| 2026-12-23 M3-6 固定回归 | 执行 `pnpm run test:mvp`（[`scripts/mvp-walkthrough.mjs`](../scripts/mvp-walkthrough.mjs)），隔离 Docker Compose 启动全部 6 服务 + 迁移 + 无头 Chrome，使用确定性本地模型 Stub | 全程 1 分 14 秒一次通过。Go 全部 12 个测试包（并发建表、3 秒锁超时、DDL 失败回滚、`readquery`、`exportsvc` 等）通过；[7 步客户管理剧本](../examples/demos/customer-crm-walkthrough.md)与全部故障用例通过：v0 预演不建表→驳回→重提批准 v1（重复确认幂等）→CRUD/编辑/软删/409 冲突→ChatBI 只读柱状图对账（`active:1, lead:1`）→对话挂载 `export_excel`（0 DDL）+ SSE 断流按 ID 查回并批准升 v2→重登筛选导出 5 列中文表头 XLSX 仅含甲（只读用户按钮隐藏、直连导出 403、查询手机号被拒）→0/5000/5001 导出边界与 `=SUM(A1:A2)`/`+1+1` 字面量字符串（0 临时文件残留）→回退 v1 发布 v3 且旧 v2 提案返 409 并命中审计→停用 Redis 刷新仍读取 v3。详见 [MVP 验收报告与操作手册](../examples/demos/mvp-acceptance/) |
| 2026-12-23 M3-6 真实试跑 | 执行 `pnpm run eval:mvp`，隔离 Docker Compose 复用默认官方模型 `gemini-4-hydrogen`（ID `b337a88d-7f61-497e-8579-db0c9cf1f2b4`，版本 4） | 4 个批次如实归档于 [MVP 验收报告](../examples/demos/mvp-acceptance/)：步骤 1（建表提案）、步骤 2（驳回、重提批准 v1、幂等重放）、步骤 3（CRUD/409）、步骤 4（UI 只读统计柱状图 `活跃:1, 潜在客户:1`）均经真实模型验证通过；发现步骤 1 原始提示词未明示字段权限时模型未自动给 `phone` 写入 `permissionKey`；后续步骤 5–7 因上游 Gemini 兼容接口连续返回 HTTP 503 停止重试，待上游稳定后可重跑 `pnpm run eval:mvp` 补齐 |
| 2026-12-24 M4-1 | 基线 `0ad103c` 加工作区改动，Windows、Node 22.23.5、pnpm 10.17.0、Go 1.24.5、Python 3.12。执行工作区 `build`、`typecheck`、`test`、`check:contracts`、`validate:examples`、Go 契约/注册表/提案单测与 Python Ruff/单测 | 扩展 `reorder_view_columns` 与 `upsert_form_field` 受限 Patch，三端契约与 JSON Schema 同步通过。Schema 39/39、Web 24/24（含 [configurator.test.tsx](../apps/web/test/configurator.test.tsx)）、BFF 13/13、UI 10/10、Python 84/84（Ruff 0 错误）、Go 契约/注册表/提案单测全部通过。Web 生产构建 `ViewConfigurator` 独立懒加载分包 gzip 5.24 kB |
| 2026-12-24 M4-1 联调 | 执行 `pnpm run test:configurator`（[`scripts/configurator-browser.mjs`](../scripts/configurator-browser.mjs)），隔离 Docker Compose 无模型启动 `postgres`、`preview-postgres`、`redis`、`core-engine`、`bff`、`web` Nginx + 无头 Chrome | 1 分 0 秒全程通过：Go `internal/contracts`、`internal/registry`、`internal/proposal` 实库集成测试通过；浏览器中从「配置视图」上移 `所属公司` 至首列、隐藏 `创建时间`、将 `所属公司` 表单控件切换为 `textarea`（跨 2 列），经可信审批卡（0 SQL、视图含 `调整顺序` 差异）人工确认升至 v2 并实时生效；从配置器直接回退至 v1 发布 v3，列序、可见性与 `<input>` 控件完整恢复且业务数据保留；切换只读账号隐藏入口且直连 `POST /api/proposals` 返 403 |
| 2026-12-24 M4-2 | 基线 `0ad103c` 加工作区改动，Go 1.24.5、PostgreSQL 16、Redis 7.4。执行 `go vet -mod=readonly ./...`、`go test -mod=readonly -count=1 ./...` 与 `pnpm run test:policies`（[`scripts/policy-integration.mjs`](../scripts/policy-integration.mjs)） | [0007_policies.sql](../services/core-engine/migrations/0007_policies.sql) 与 [gateway 统一策略引擎](../services/core-engine/internal/gateway/fine_policy.go) 全量通过 Go 全部 12 个测试包实库集成测试（53 秒）。[fine_policy_test.go](../services/core-engine/internal/gateway/fine_policy_test.go)、[policy_integration_test.go](../services/core-engine/internal/crud/policy_integration_test.go) 与 [two_person_test.go](../services/core-engine/internal/proposal/two_person_test.go) 验证：字段读写与 SQL 层确定性脱敏（`phone` 脱敏为 `139****0001`，禁止筛选/排序/分组防 Oracle 泄露）、参数化行过滤横跨 Registry、CRUD（含写入前校验与更新防越界逃逸）、ChatBI、同步导出及插件授权边界 `AuthorizePluginData`；双人模式拒绝提案人自批（返 `PermissionDenied` 且落审计不建表）、第二审批人批准升 v1；`SetUserRoles` 原子更新角色并递增 `auth_version`，使旧人类 JWT 与全部旧问答/导出委托令牌立即返 `Unauthenticated` |
| 2026-12-24 M4-3 | 基线 `0ad103c` 加工作区改动，Node 22.23.5、Go 1.24.5、PostgreSQL 16、Redis 7.4。执行 `@forma-ai/plugin-sdk` 构建/类型检查/测试、`go vet ./...` 与 `pnpm run test:policies` | [`@forma-ai/plugin-sdk`](../packages/plugin-sdk/) 4/4 通过（取代原占位测试）。[0008_plugins.sql](../services/core-engine/migrations/0008_plugins.sql) 与 [internal/plugins](../services/core-engine/internal/plugins/) 通过 Go 全部 13 个包实库集成验收（43 秒）：覆盖精确 semver 清单校验、配置契约与 `secretRef` 拒绝明文凭据、新装默认 `disabled`、停用拒绝、隔离 Node 子进程运行 [customer-sync 样例](../examples/plugins/customer-sync/)（清空宿主敏感环境变量、按 M4-2 脱敏与行过滤读取 2 条记录）、250 ms 硬超时强杀返 `DeadlineExceeded`、Webhook 出站 SSRF/私网/元数据 IP/重定向拦截与 HMAC-SHA256 签名投递，以及 9 条对应 `sys_audit_logs` 审计核对 |
| 2026-12-24 M4-4 | 基线 `0ad103c` 加工作区改动，Node 22.23.5、pnpm 10.17.0、桌面版无头 Chrome。执行全工作区 `build`、`typecheck`、`test` 与 `pnpm run test:sandbox`（[`scripts/sandbox-browser.mjs`](../scripts/sandbox-browser.mjs)） | [`@forma-ai/plugin-sdk`](../packages/plugin-sdk/) 5/5、Web 27/27（含 [sandbox.test.tsx](../apps/web/test/sandbox.test.tsx)）全部通过；`PluginViewSandbox` 独立懒加载分包 gzip 3.86 kB。真实 Chrome 隔离 E2E 验证：[customer-kanban 样例](../examples/plugins/customer-kanban/)在 `sandbox="allow-scripts"` 不透明源下正常渲染脱敏客户卡片并回传合法 `select_record`；恶意探针访问宿主 `window.parent.document.cookie`、`document.cookie`、`localStorage` 与 `fetch(host + '/api/secret')` 全部被隔离/CSP `connect-src 'none'` 阻断（0 泄露请求），伪造 `channelId` 与 `forma:plugin:get_token` 消息均被拦截；崩溃插件触发自动隔离提示且标准数据表不受影响 |
| 2026-12-24 M4-6 | 基线 `0ad103c` 加工作区改动，Go 1.24.5、Python 3.12、PostgreSQL 16、Redis 7.4。执行 `go vet -mod=readonly ./...`、`pnpm run test:policies`（全 14 个 Go 包实库集成）、Python `ruff check app tests` 与 `pytest -q` | [0009_async_export.sql](../services/core-engine/migrations/0009_async_export.sql)、[internal/asyncjobs](../services/core-engine/internal/asyncjobs/) 与 [templates.py](../services/ai-orchestrator/app/data_worker/templates.py) / [async_export.py](../services/ai-orchestrator/app/data_worker/async_export.py) 全部通过验收：Go 全部 14 个测试包（含 `migrations` 0009 与 `internal/asyncjobs` 完整实库用例）40 秒通过，Python Ruff 0 错误、全量 `pytest` 208/208 通过。覆盖超阈值（`>5000`）与复杂模板切换、`sys_async_jobs`+`sys_outbox` 同事务入队与幂等去重、队列重复投递拦截（`ErrAlreadyLeased`/`ErrAlreadyTerminal`）、Worker 中断租约超时接管与过期执行者栅栏（`ErrLeaseLost`）、显式/崩溃重试上限转 `failed`、排队中与完成后下载前双重撤权（含 M4-2 字段策略撤权）、文件过期拒绝与物理文件清理、3 套白名单模板零公式（0 `<f>` 节点）及 SHA-256 完整性校验 |
| 2026-12-24 M4-5 | 基线 `0ad103c` 加工作区改动，Node 22.23.5、pnpm 10.17.0、Go 1.24.5、Python 3.12（PyYAML 6.0.5）、Docker 28.3.2。执行 `pnpm run check:contracts`、`build`、`typecheck`、`test`、`node scripts/check-compose.mjs`、`pnpm run check:helm` 与 `pnpm run test:release`（[`scripts/release-acceptance.mjs`](../scripts/release-acceptance.mjs)） | [Helm Chart](../deploy/helm/forma/)（`migrate` pre-install/pre-upgrade Hook、4 服务 Deployment/Service、Ingress SSE 关闭缓冲、PDB、NetworkPolicy 与 5 条 PrometheusRule 告警）通过 `check-helm.mjs`（本机无 `helm` 二进制，由 Go 真实 `text/template` 引擎渲染 + PyYAML 6.0.5 严格解析全部 18 份 K8s 清单并验证最小凭据边界与非 root/seccomp 安全基线；装有 `helm` 时自动切 `helm lint/template --strict`）。全工作区契约/构建/类型检查/单测（Web 27/27、BFF 13/13、UI 10/10、Schema 39/39、SDK 5/5）与 Compose 边界检查全部通过。`pnpm run test:release` 在 58.8 秒内一次通过 6 项实库运维演练：① 全栈部署与 9 份迁移幂等重跑；② `customers` v1→v2 停用 `company`→回退发布 v3 并保留原值；③ `pg_dump -Fc` 全量备份→破坏性 `DROP SCHEMA`→`pg_restore` 完整恢复（实测发现 `--no-owner` 会破坏 `app_data` 归属 `forma_core` 的权限边界，已修正并记入 SOP）；④ `JWT_ED25519_SEED`/`CORE_BFF_KEY`/`CORE_AI_KEY` 轮换使旧会话立即 401、重登恢复；⑤ PG 停机触发 `/readyz` 503 告警探针与重启恢复；⑥ Redis 停机降级直读 PG（CRUD 200）及 AI 停机返回 502/503 + SSE error 而 CRUD 写入 201 不中断。已归档[生产部署指南](./guides/production-deployment.md)与[插件开发指南](./guides/plugin-development.md) |
| 2026-12-26 M7（M7-01 至 M7-12 全收官） | 基线 `e5c92ce` + M7 完整实现。依次验证 `check:contracts`、`check:helm`、`build`、`typecheck`、`test`、Go `vet`/`test`（17/17）、Python `ruff`/`pytest`（243/243）、隔离容器 A/B/C 压测矩阵与 30 分钟 `c-soak-20261226`、以及 `m7-g01-trace`、`m7-04-eval`、`test:model-gateway`、`m7-09-resilience`、`m7-11-eval`、`m7-12-eval` 六套全栈回归 | **M7 全部 12 项任务均已验证并归档**（详见 [M7 开发进度表](./m7-model-gateway.md)）。① A→B→C 同构矩阵：50c P95 `1040.9 → 531.8 → 515.4 ms`（-50.5% vs A，平台开销 -51.6% vs B）、100c P95 `1923.0 → 582.8 → 524.9 ms`（-72.7% vs A，平台开销 -69.9% vs B）、稳态新建连接 0、30 分钟长稳 179,698 次 0 失败 0 内存/FD 漂移；② Go 网关实现 API Key 零出 Core、`ai_gateway` 永久禁用 `ResolveModel` 与 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 彻底撤销旧凭据接口；③ M7-11 落地显式工作区多模型策略（`default_only`/`task_role`/`weighted_pool`、禁静默跨商、SWRR 70/30 精确分流与熔断前导流，轻量路由+快路径综合降本 -49.8%）；④ M7-12 落地 Redis 多副本原子滑动窗配额（2 副本 0 超发）与独立 `core-engine model-gateway` 评估及崩溃/Redis 停机恢复演练，决策默认保持内嵌 Core、多副本必开 `CORE_MODEL_QUOTA_MODE=redis`。未运行 `eval:*` 外部付费模型调用 |
| 后续 | M0-3（可选） | M1 至 M7 全部规划里程碑均已完成并归档自动化验收。待在具备对应环境时补充：本机/CI 原生 `helm lint`/`template`、GitHub Actions 远端 CI、Go `-race` 竞态检测与低频真实付费模型 `eval:*` 复测 |
