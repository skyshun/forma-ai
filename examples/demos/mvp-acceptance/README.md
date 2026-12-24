# M3-6 完整 MVP 验收报告与操作手册

本文归档 [客户管理验收剧本](../customer-crm-walkthrough.md) 的 M3-6 完整 MVP 验收证据、版本差异、问答对账、XLSX 校验、故障演练、操作手册及失败记录。**固定模型响应回归**与**真实模型试跑**分开记录；全文使用隔离环境与合成数据，不含任何凭据或真实客户信息。

## 1. 环境与复验命令

- **代码基线**：`0ad103c` 加 M3 工作区改动
- **运行环境**：Windows 11，Node `v22.23.5`，pnpm `10.17.0`，Go `1.24.5`，Python `3.12`，Docker Compose（隔离随机项目名，启动 `postgres`、`preview-postgres`、`redis`、`migrate`、`core-engine`、`ai-orchestrator`、`bff`、`web` Nginx + 无头桌面版 Chrome）
- **自动化脚本**：[`scripts/mvp-walkthrough.mjs`](../../../scripts/mvp-walkthrough.mjs)（退出自动清理容器、网络、数据卷与本地镜像，结构化报告写入被 Git 忽略的 `tmp/mvp/`）

```powershell
# 1. 固定模型响应回归（含 Go 全包集成测试 + 7 步浏览器剧本 + 全部故障用例，无需外网和 API 额度）
pnpm run test:mvp

# 2. 真实模型试跑（复用本地已启用的默认官方模型加密配置，消耗真实 API 额度）
pnpm run eval:mvp
```

---

## 2. 固定模型响应回归（全部通过）

- **执行时间（UTC）**：`2026-12-23T09:24:41Z` – `2026-12-23T09:25:43Z`（含容器构建与清理共 1 分 14 秒）
- **模型配置**：本地确定性 Stub（`model: a`，`version: 1`，`http://127.0.0.1:18765/a/v1`，脚本 [`model_stub.py`](../../../services/ai-orchestrator/tests/model_stub.py)）
- **总结论**：**通过**（Go 全部 12 个测试包 + 7 步剧本 + 3 项故障用例全部 PASS，失败 0，容器临时文件残留 0）

### 2.1 七步剧本逐项结果

| 步骤 | 结论 | 耗时 (ms) | 关键结构化断言与脱敏证据 |
| --- | --- | ---: | --- |
| 1 · 对话新建 `customers` 提案 | PASS | 1924 | 提案 `6da5fdad-1023-473f-a465-44e3642b9ab5`，`baseRevision=0`，`riskLevel=warning`，差异项 `data:7 / view:18 / action:3`，预演 SQL 非空；批准前 `app_data.customers`、`sys_schemas` 与侧边栏菜单均不存在 |
| 2 · 驳回、重提批准与幂等重放 | PASS | 1207 | 驳回 `6da5fdad-...` 后表仍不存在；新提案 `21076aac-8ff0-4fb2-a507-08a5856ad166` 人工确认升至 `v1`；重复确认同一提案返回 `200` 且 `newRevision=1`；侧边栏出现「客户管理」，`v1` 无 `builtin_export` 按钮，`phone.permissionKey=customers.phone` |
| 3 · CRUD、编辑、软删除与唯一冲突 | PASS | 68 | 录入甲（`active`）、乙（`active`）、丙（`lead`）；编辑甲公司为 `星河集团`；软删除乙；重复录入甲手机号 `13900000001` 返回 `409`；列表剩余 2 条（甲、丙） |
| 4 · 只读统计对账 | PASS | 652 | ChatBI 返回柱状图（`visualization=bar`），UI 显示 `已成交` 与 `潜在客户`，结构化对账 `{ active: 1, lead: 1 }`；`sys_schemas.current_revision` 保持 `1`，`pending` 提案数为 `0` |
| 5 · 对话挂载导出按钮 + SSE 断流按 ID 查回 | PASS | 391 | 提案 `b559a612-10f1-458c-95c5-5b531cd9f527`（`turnKey=m36-export-mount-01`），`baseRevision=1`，`dryRunSqlPreview` 长度为 `0`；模拟 SSE 断流后通过 `GET /api/copilot/sessions/:id/turns/:key` 与 `GET /api/proposals/:id` 查回同一提案与一致 `planHash`；人工批准升至 `v2`，业务行仍为 2 条 |
| 6 · 重登导出 XLSX 对账与只读用户权限校验 | PASS | 1293 | 退出重登进入「客户管理」可见 `v2` 与「导出 Excel」；按 `status=active` 导出 1 行（2 行×5 列），中文表头顺序为 `客户姓名 / 手机号 / 所属公司 / 客户状态 / 创建时间`，数据为 `甲 / 13900000001 / 星河集团 / 已成交`，无公式节点；切换 `reader@example.test` 后按钮不可见，直连导出返 `403`，询问手机号命中 `intent: refuse` |
| 7 · 回退恢复第 1 版（v3）与旧提案 409 | PASS | 638 | 先基于 `v2` 生成待审批加列提案，再申请回退至 `v1` 并批准发布 `v3`；「导出 Excel」按钮消失，甲（`星河集团`）与丙均保留；再尝试批准旧 `v2` 提案（请求 ID `m36-stale-409`）返回 `409`，`sys_audit_logs` 记入对应拒绝记录，`current_revision` 保持 `3` |

### 2.2 版本差异摘要（v0 → v1 → v2 → v3）

| 版本 | 来源操作 | Data 层变化 | View / Action 层变化 | 业务 DDL / 数据影响 |
| --- | --- | --- | --- | --- |
| `v1` | 对话生成 Data 并人工批准 | 新增 `customers`（6 字段：`id`、`full_name`、`phone` 唯一且受 `customers.phone` 保护、`company`、`status` 四态默认 `lead`、`created_at`） | 派生默认列表/表单视图与 3 个基础动作（新增、编辑、删除） | 隔离库预演后建表 `app_data.customers` |
| `v2` | 对话生成 `mount_action` Patch 并人工批准 | 无字段/表结构变更 | 新增工具栏导出动作 `export_excel`（`builtin_export`、`xlsx`、5 列顺序、同步上限 5000） | **0 条业务 DDL**，2 条业务记录不变 |
| `v3` | 回退恢复 `v1` 配置并人工批准 | 与 `v1` 配置一致（不改写 `v1`/`v2` 历史） | 移除 `export_excel` 按钮，恢复 3 个基础动作 | **0 条破坏性 DDL**，甲、丙业务记录与修改全部保留 |

### 2.3 补充故障用例结果

| 故障用例 | 结论 | 耗时 (ms) | 验证内容与实测数据 |
| --- | --- | ---: | --- |
| Go Core 全包并发与事务原子性 | PASS | 27676 | `go test -p 2 -mod=readonly -count=1 ./...` 12 个包全过；[`internal/proposal`](../../../services/core-engine/internal/proposal/integration_test.go) 验证同资源并发建表仅 1 成功、持锁超 3 秒超时、DDL 后事务/审计失败回滚不留半成品；[`internal/readquery`](../../../services/core-engine/internal/readquery/) 与 [`internal/exportsvc`](../../../services/core-engine/internal/exportsvc/) 验证 `forma_readonly` 只读与隔离 |
| SSE 断流按 ID 恢复 | PASS | 含于步骤 5 | 提案提交后分别按 `turnKey` 与 `proposalId` 读回同一提案及 `planHash`，无需重调模型 |
| 导出 0 / 5000 / 5001 行边界与公式样式字面量 | PASS | 3074 | `0` 行返回合法 1 行表头工作簿；合成 `=SUM(A1:A2)` 与 `+1+1` 保持字符串类型 `s` 且 XML 含 0 个 `<f>` 公式节点；`5000` 行完整导出（5001 行含表头）；`5001` 行返回 `422 EXPORT_LIMIT_EXCEEDED` 禁止静默截断；`ai-orchestrator` 临时目录残余文件 `0` |
| 停用 Redis 降级读当前版本 | PASS | 1667 | `docker compose stop redis` 后刷新浏览器并进入「客户管理」，仍从主库正常读取 `v3` 与 `星河集团` 记录；演练后自动恢复 Redis |

---

## 3. 真实模型试跑记录（部分通过，受上游 503 阻断）

- **模型配置**：工作区默认模型 `gemini-4-hydrogen`，配置 ID `b337a88d-7f61-497e-8579-db0c9cf1f2b4`，配置版本 `4`，兼容接口 `https://generativelanguage.googleapis.com/v1beta/openai`（仅通过 [`live-routing.mjs`](../../../scripts/live-routing.mjs) 复制密文到隔离库，脚本全程不接触明文密钥）
- **总结论**：**步骤 1–4 经真实模型验证通过；步骤 5–7 因上游 Gemini 兼容接口连续返回 HTTP 503 未能完成全链路补测**（停止重复重试以避免触发更长限流，待上游服务稳定后可单独重跑 `pnpm run eval:mvp` 补齐）

| 批次（UTC） | 隔离库参数 | 实测结果 | 观察与失败原因 |
| --- | --- | --- | --- |
| 批次 1 (`09:04:39Z`) | `timeout=15s, max_retries=0`（继承 `live-routing.mjs` 初始值） | 步骤 1 **PASS**（18769 ms，提案 `7be3afb5-...`，`data:7 / view:18 / action:3`）；步骤 2 驳回成功，重提失败 | 连续调用无节流且禁用重试，步骤 2 重提返回 `AI 不可用`（上游超时或 503） |
| 批次 2 (`09:07:24Z`) | `timeout>=45s, max_retries=2`，步间 5s 节流 | 步骤 1 **PASS**（39997 ms）、步骤 2 **PASS**（19711 ms，批准 `v1` 与幂等重放通过）、步骤 3 **PASS**（66 ms）、步骤 4 UI 查询返回 **HTTP 200** 且页面渲染柱状图 `活跃: 1 / 潜在客户: 1` | 测试脚本初版按硬编码标签 `已成交` 查找 UI（未正确读取 `data.fields[].validation.enumOptions`），导致步骤 4 断言误超时 |
| 批次 3 (`09:12:23Z`) | `timeout>=45s, max_retries=2`，修正 Schema 读取 | 步骤 1 **PASS**（20763 ms）、步骤 2 **PASS**（38044 ms，读取真实枚举标签 `{ lead: 潜在客户, active: 活跃, paused: 暂停, churned: 已流失 }`）、步骤 3 **PASS**（65 ms）、步骤 4 UI 首次查询 **PASS**（HTTP 200） | 脚本在步骤 4 发起冗余的第二次 `/query` 对账请求时撞上游 `HTTP 503`；同时捕获关键产品差距：步骤 1 原始提示词未明示字段权限，`gemini-4-hydrogen` 未自动为 `phone` 写入 `permissionKey`（`phonePermissionKey: null`） |
| 批次 4 (`09:20:45Z`) | 移除步骤 4 重复请求，步间 13s 节流，503 显式重试 ≤ 2 次 | 步骤 1 三次尝试均收到上游 `POST /internal/ai/sessions/:id/route -> 503 Service Unavailable` | 上游 Gemini 预览接口进入连续 503，停止重试并如实归档 |

### 真实模型试跑发现的两项真实问题

1. **敏感字段权限声明差距**：剧本步骤 1 提示词仅描述「手机号 `phone` 必填且唯一」，未写明字段权限键；真实模型按字面生成 `phone.permissionKey = null`（而静态样例与确定性 Stub 显式带 `customers.phone`）。若依赖对话自动建表实现字段级隐藏，需在提示词中明确要求敏感字段权限键，或在 M4-2 字段/行策略阶段补充默认敏感列策略提示。
2. **上游 503 波动与配置建议**：与 [M3-1a 路由实测](../ai-routing/gemini-20261223.md) 一致，`gemini-4-hydrogen` 在短时间连续请求下易返回上游 HTTP 503，生产/演示环境建议将后台模型配置保持 `timeout_seconds >= 45`、`max_retries >= 2` 并适当控制高频连续请求；模型不可用时普通 CRUD、导出与回退不受影响。

---

## 4. 失败与排查记录

| 阶段 | 现象 | 根因 | 处理与结果 |
| --- | --- | --- | --- |
| 固定回归首轮（`task-439`） | Go 全包集成测试 50.8s 通过后，步骤 1 等待审批卡 18s 超时 | `docker compose exec -d ai-orchestrator python /tmp/model_stub.py` 后台拉起后未等待端口 `18765` 就绪即发起登录与对话 | 在 [`scripts/mvp-walkthrough.mjs`](../../../scripts/mvp-walkthrough.mjs) 增加 `127.0.0.1:18765` TCP 就绪探活循环；单命令 `pnpm run test:mvp` 1m14s 全程稳定通过 |
| 真实试跑批次 1–3 | 见第 3 节批次表 | (1) `live-routing.mjs` 默认 `max_retries=0` 与 `15s` 超时偏紧；(2) 脚本读取 BFF 资源接口时字段路径误写为 `dataSchema` 而非 `data`；(3) 步骤 4 重复发起了两次统计查询 | 仅在隔离评测库中放宽 `timeout>=45s, max_retries=2`，修正 `data/action` 与 `validation.enumOptions` 解析，改为直接捕获步骤 4 单次 UI SSE 响应对账 |
| 真实试跑批次 4 | 步骤 1 连续 3 次返回上游 HTTP 503 | 外部 Gemini 兼容接口服务不可用/限流 | 停止重试避免滥用配额，如实记录步骤 1–4 实测通过、步骤 5–7 待上游稳定后补测 |

---

## 5. Forma MVP 操作手册

### 5.1 启动与初始化

```powershell
# 1. 复制环境变量模板并补齐必需密钥（切勿提交 .env）
Copy-Item .env.example .env

# 2. 启动全部 6 个核心服务（含迁移）
docker compose --env-file .env -f deploy/docker-compose.yml --profile full up --build -d --wait

# 3. 初始化默认管理员账号（交互输入密码，可按需授予演示字段权限）
docker compose --env-file .env -f deploy/docker-compose.yml --profile full exec core-engine /core-engine bootstrap-admin
```

打开浏览器访问 Web 地址（默认 `http://localhost:8080`，详见 [本地调试指南](../../../docs/guides/local-debug.md)）。

### 5.2 配置模型（可选，无模型仍可用 CRUD 与手工草稿）

1. 使用管理员账号登录，进入侧边栏 **「系统管理 → 模型配置」**。
2. 点击 **「新增模型」**，填写显示名称、OpenAI 兼容 Base URL、模型 ID、API Key，建议超时 ≥ 45 秒、重试 2–3 次。
3. 先点击 **「测试连接」** 确认连通，再点击 **「设为默认」** 立即生效（无需重启服务）。

### 5.3 对话建模、审批与回退

1. 打开侧边栏 **「AI 助手」**，用自然语言描述建表或修改需求（如新增字段、挂载导出按钮）。
2. 所有结构与动作变更均在独立 `preview-postgres` 预演并展示 **「可信提案审批卡（来自 Core）」**（含三层差异、风险级别、预演 SQL）。未点击 **「批准并应用 → 确认批准」** 前不会修改业务表或菜单。
3. 若对话流中途断线，可刷新或按会话轮次/提案 ID 查询已生成的同一提案，不会重复调用模型或重复落库。
4. 需要撤销已发布版本时，在目标资源页面打开版本回退并确认回退提案——系统会发布新的递增版本号（如 `v2 → v3` 恢复 `v1` 配置），不改写历史且保留业务数据。

### 5.4 只读问答（ChatBI）与同步 XLSX 导出

- **只读问答**：在「AI 助手」中直接提出单表统计问题（如「按客户状态统计人数」）。Core 在独立只读连接池 `forma_readonly` 中执行（上限 5 秒、500 行），按当前登录用户权限裁剪列，零提案且不改表结构。
- **同步导出**：挂载 `builtin_export` 动作并批准后，拥有 `app:<resource>:export` 与全部导出列权限的用户可在列表工具栏点击 **「导出 Excel」**，按当前筛选条件同步导出 XLSX（上限 5000 行；超过 5000 行返回超限提示，禁止静默截断；公式样式文本按纯字符串写入）。

### 5.5 故障降级与日常巡检

- **模型不可用**：仅影响 AI 对话路由、生成与问答，所有已发布资源的列表、筛选、增删改、导出与人工审批/回退继续正常运行。
- **Redis 临时中断**：缓存不可用时 Core 自动回源主库读取当前发布版本元数据，保证页面与数据可读；恢复 Redis 后缓存自动重建。
- **回归验证命令**：
  - 基础单测与契约：`pnpm run check:contracts`、`pnpm run build`、`pnpm run typecheck`、`pnpm run test`
  - 分项联调：`pnpm run test:dual`、`pnpm run test:models`、`pnpm run test:generation`、`pnpm run test:chatbi`、`pnpm run test:export`、`pnpm run test:copilot`
  - 完整 MVP 验收：`pnpm run test:mvp`（固定回归） / `pnpm run eval:mvp`（真实模型试跑）
