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
| [ ] | M3-1 | Python / Go · 会话、目录与路由 | M1-3、M0-6 | Pydantic 契约适配、会话归属与清理、受限委托生效。冻结至少 20 条查询、变更、歧义及拒绝用例，记录模型、预期和逐条结果。歧义需澄清，越权执行为 0 |
| [ ] | M3-2 | Python · 结构化生成 | M1-4、M3-1 | 新建仅生成 Data，修改仅 Patch。结构、跨层引用、Core 预演逐级校验。最多额外修复 3 次，耗尽后请求澄清，不保存无效提案 |
| [ ] | M3-3 | Python / Go · 只读问答 | M1-5、M3-1 | 单表计划经 Go 校验编译，事务只读，查询上限 5 秒、500 行。语义错误最多额外纠正 2 次，权限错误立即终止。表格、指标和柱状图与固定数据对账 |
| [ ] | M3-4 | Python / Go / BFF · 同步 XLSX | M1-5、M2-1 | 授权并固化动作，按当前筛选和允许列顺序写入中文表头，文本按字面量处理。建议上限 5000 行，超限提示缩小筛选，禁止静默截断。验证空集、边界值、取消与清理 |
| [ ] | M3-5 | Web / BFF · Copilot | M2-3、M3-2、M3-3、M3-4 | SSE 显示文本、工具状态、问答卡和可信提案，复用 M2 审批页组件。断流可查结果，取消释放上游资源，重连不重复提交 |
| [ ] | M3-6 | 产品 / 测试 · 完整 MVP 验收 | M2-4、M3-5 | 固定模型响应回归和真实模型试跑分开记录。通过[演示剧本](../examples/demos/customer-crm-walkthrough.md)，保存版本差异、问答对账、XLSX 校验、操作手册和失败记录 |

### M4 · 扩展、权限与生产准备

| 状态 | ID | 责任与交付 | 前置 | 完成标准 |
| --- | --- | --- | --- | --- |
| [ ] | M4-1 | Web · 可视化配置器 | M2-4 | 扩展受限 Patch，支持列顺序、显隐与控件映射，保存经预览审批并可回退 |
| [ ] | M4-2 | Go · 字段、行策略与双人审批 | M3-6 | 字段读写、脱敏及行过滤覆盖 CRUD、问答、导出、插件。双人模式拒绝自批，角色变化后旧授权失效 |
| [ ] | M4-3 | SDK / Go · 后端插件 | M4-2 | 版本清单、配置校验、Webhook 出站限制、隔离 Worker、超时、停用与审计生效。归档可运行样例 |
| [ ] | M4-4 | Web · 自定义视图沙箱 | M4-3 | 独立源 iframe、CSP 与受限消息通道通过隔离测试。宿主凭据不可见，插件故障不阻断标准页 |
| [ ] | M4-5 | 平台 · 发布验收 | M4-1 至 M4-4、M4-6 | Helm 模板和测试部署通过。演练迁移、回退、备份恢复、密钥轮换、告警与降级。归档生产部署和插件开发指南 |
| [ ] | M4-6 | Python / Go · 异步导出 | M3-4、M4-2 | 按资源限制切换异步任务。验证队列重复投递、进程中断、重试上限、权限撤销、文件过期与清理。复杂格式用模板白名单 |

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
| 后续 | M0-3、M3-1 | 远端 CI 和竞态检测待运行。下一项为会话、目录与路由，验证受限委托与会话归属 |
