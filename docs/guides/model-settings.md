# 模型配置与本地验证

## 第一次接入

在仓库根目录运行 `pnpm run up:full`。登录 [本地工作区](http://localhost:3000/)，以管理员身份打开「系统管理 → 模型配置」。启动命令会为本地 Core 生成缺失的独立主密钥，保留已有配置。已有部署请先备份数据库和密钥。只有 Web、BFF、Core 运行时可以管理配置，连接测试需要 Python 服务在线。

| 服务商 / 平台 | Base URL 示例 | 协议自动识别 |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | OpenAI Chat Completions（自动附加 `/chat/completions`） |
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | OpenAI Chat Completions（自动附加 `/chat/completions`） |
| 第三方 / 中转（Chat Completions） | `https://api.example.com/v1` 或 `https://api.example.com/v1/chat/completions` | OpenAI Chat Completions（自动适配 `max_tokens` / `max_completion_tokens`） |
| 第三方 / 中转（Responses API） | `https://relay.example.com/responses` 或 `https://api.openai.com/v1/responses` | OpenAI Responses API（直接 POST 至该地址，自动兼容标准格式、推理块、极简 `input` 载荷与 SSE） |

[OpenAI API 与 ChatGPT 订阅分开计费](https://help.openai.com/en/articles/8156019-how-can-i-move-my-chatgpt-subscription-to-the-api-platform)。Gemini 使用 [OpenAI 兼容接口](https://ai.google.dev/gemini-api/docs/openai)，额度和费用以 [Gemini API 项目](https://ai.google.dev/gemini-api/docs/billing)为准。请按账号可用范围选择模型。只在受信任的管理页面输入 API Key，不要提交账号密码、Cookie 或密钥到聊天、代码库或工单。

1. 点击「新增模型」，可快捷选择 OpenAI、Gemini 或「自定义/中转」，填写显示名称、接口地址、模型 ID 和 API Key，建议先用 15 秒超时、0 次重试。保持启用并保存。系统根据接口地址自动识别 Chat Completions 或 Responses API，切换默认模型后立即对路由、结构化生成与 ChatBI 全部生效，无需修改配置文件或重启服务。
2. 点击「测试连接」。测试会向所选服务商发起一次真实请求，可能计费。它只发送固定的探测文本，不发送业务数据。测试不更改默认项，不重试，超时上限 24 秒。成功表示接口可用，路由精度需单独评测。
3. 点击「设为默认」。不同配置可以使用同一地址和不同模型 ID。下一次路由会重新读取工作区默认项。停用或删除默认项前，先切换到其他模型或点击「清空默认」。没有可用默认项时，普通 CRUD 仍可使用。
4. 编辑时留空 API Key 会保留原密钥。更换 Base URL 必须重新输入密钥。版本冲突时刷新列表后再编辑。替换主密钥前需要迁移现有密文，当前没有自动轮换功能。

## 安全边界与配置

- [迁移 0006](../../services/core-engine/migrations/0006_models.sql)以工作区为单位限制默认配置。API Key 由 Go 使用 AES-GCM 加密，密文与工作区、配置 ID 和接口地址绑定。只向管理端返回掩码。独立的 `CORE_MODEL_KEY` 仅供 Core 使用，需与数据库分开保管和备份。
- 只有管理员能管理配置和签发 `model_test` 委托。Python 用自身服务身份及短时委托获取本次所需的凭据。普通 `route` 委托只可解析当前启用的默认项。密钥不会传入提示词。内部 gRPC 仅适用于可信本机网络，跨主机需配置传输加密。
- Core 与 Python 共用 `AI_MODEL_BASE_URLS` 策略：默认 `*`（动态模式）允许管理员在后台动态接入**任意公网 HTTPS** 模型或中转接口，同时在 Go 配置校验与 Python 出站前执行双重 SSRF 防护（禁止 `http://`、凭据用户信息、查询串、`..` 路径穿越、本地/私网/链路本地/云元数据 IP 及 `.local`/`.internal`/`localhost` 域名，并禁用 HTTP 重定向）；生产如需锁定少数官方地址，可将 `AI_MODEL_BASE_URLS` 设为逗号分隔的精确地址列表（不含 `*`）。只对显式列入白名单的 `http://127.0.0.1:端口` 开放本机测试。
- `AI_ROUTER_MODE=openai` 从 Core 读取配置，旧版 `LLM_*` 变量不再生效。仅隔离开发回归可显式启用 `rules`。连接测试始终调用界面中选定的服务。调用失败不会自动切换到本地规则。
- 超时可设 1 至 120 秒，额外重试可设 0 至 3 次。上游调用仍受短时委托有效期限制，超时或过期时本轮不会写入会话。模型只接收目标资源标识和经过常见号码、邮箱遮盖的提问，仍需避免输入敏感信息。

## 接口与复验

| 管理接口 | 行为 |
| --- | --- |
| `GET /api/models` | 返回当前工作区配置、掩码和默认标志 |
| `POST /api/models`、`PATCH /api/models/:id` | 新建或全量编辑，编辑提交当前 version |
| `POST /api/models/:id/test` | 通过 BFF 申请委托，Python 测试指定配置并回报结果，返回成功标志或脱敏错误 |
| `POST /api/models/default` | 提交配置 id，空字符串明确清空默认项 |
| `DELETE /api/models/:id` | 提交当前 version，删除非默认且未被活跃调度策略引用的配置 |
| `GET /api/models/routing-policy`、`PUT /api/models/routing-policy` | 仅人类管理员可读写工作区多模型调度策略（`default_only` / `task_role` / `weighted_pool`） |

运行 `pnpm run test:models`。脚本使用独立 Docker 项目、无头 Chrome、两条回环地址和合成密钥，复用 [30 条确定性路由用例](../../examples/demos/ai-routing/)，随后检查模型连接、切换、重启、审计、脱敏和非管理员拒绝。临时项目结束后清理，不访问真实模型。

### 真实模型评测

在本机 Compose 管理员已配置并选择可用默认模型后，运行 `pnpm run eval:routing` 可评测 [M3-1 冻结输入](../../examples/demos/ai-routing/cases.json)。此命令会消耗 API 额度。评测使用独立 Docker 项目，仅读取本地 default 工作区在两个官方地址之一的已启用默认配置。加密的密钥随配置通过内存传递至隔离库，独立 Core 通过现有 .env 读取同一主密钥。隔离项目仅使用随机测试账号、合成提问与样例表，不复制真实用户或业务行。脚本结束时清理临时项目和卷。只在受信任的开发机运行。

评测关闭 SDK 自动重试，相邻模型请求至少间隔 13 秒，连续两次不可用时暂停。逐条结果写入仓库 `tmp/routes-*.jsonl`，包含配置 ID、模型 ID、版本、用例 ID、预期、实际、是否调用模型、耗时与上报用量。失败时保留已完成部分。需要补测时将环境变量 `FORMA_RESUME_REPORT` 设为上次报告文件名，保持相同配置及版本再运行，之后清除该变量。脚本复用 HTTP 200 的结果，意图不符仍标记为失败。请单独归档首次失败与最终结果，禁止记录密钥、令牌、原始供应商错误或客户数据。

[2026-12-23 默认模型实测](../../examples/demos/ai-routing/gemini-20261223.md)使用上述流程完成。

## M7 Go 模型网关路径与密钥隔离

- **执行路径开关（`AI_MODEL_GATEWAY`）**：默认保持 `python`（兼容窗口）；启用 `AI_MODEL_GATEWAY=go` 后，Python 将连接测试（`ProbeModel`）、路由、查询、结构化生成与语义修复统一通过内部 gRPC `forma.v1.ModelGatewayService` 交由 Go Core 执行。业务 Prompt、历史裁剪、查询计划与审批规则均不改变。
- **密钥隔离与旧接口撤销**：
  - Go 路径中，API Key 仅在 Go Core 短事务内解密并附于本次出站请求的 `Authorization` 头，完成后立即清零内存（`clear`），绝不返回给 Python/BFF/Web 或写入日志与追踪。
  - 灰度期间为 Go 路径 AI 编排实例配置独立身份 `CORE_AI_GATEWAY_KEY`（服务名 `ai_gateway`），该身份永久禁止调用旧版 `ModelService.ResolveModel`。
  - 全量切流验证通过后，在 Go Core 设置 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1` 双层撤销 `ResolveModel`（零解密、直接返回 `PermissionDenied`）。此后若需回退，仅允许回退到上一个可用 Go 网关镜像或暂停 AI，**禁止重新开放明文密钥下发**。
- **单实例并发与限流默认预算（Go 网关）**：全局并发 `128` / 队列 `256`、工作区 `128` / `256`、单用户 `16` / `32`、单模型 `128` / `256`、独立探测通道 `8` / `16`；单实例 60 秒滑动窗 RPM/TPM 与 5 次连续上游故障熔断（15 秒冷却半开探测）。可通过 `CORE_MODEL_*` 环境变量覆盖；多副本未引入集中计数前按副本数保守规划配额。
- **复验入口**：运行 `pnpm run test:model-gateway` 可全栈验证 Go 网关密钥隔离、`ProbeModel`、流式取消、ChatBI 语义修复与变更提案审批；详见 [M7-10 发布与回退决策书](../../examples/demos/m7-baseline/m7-10-g12-release-decision.md)。
- **M7-11 多模型分工调度与受控加权分流（仅 Go 网关生效，默认关闭）**：
  - 工作区默认策略为 `default_only`（沿用单一默认模型，升级零行为变更）。
  - 仅拥有 `sys:model:manage` 的**人类管理员**可在「模型配置 → 多模型调度策略」显式启用 `task_role`（如将 `ROUTE` 指向经 `eval:routing` 校验的轻量模型，`QUERY`/`GENERATE`/`REPAIR` 保持强模型）或 `weighted_pool`（2–8 个已启用获准模型按 `1–100` 权重分配负载并隔离单模型熔断器）。
  - **禁止静默跨供应商发送**：当目标模型与默认模型（或池内成员间）指向不同服务商来源（`scheme://host[:port]`）时，Core 强制拒绝保存，除非管理员显式勾选 `allowCrossProvider=true` 并留存 `ai_model_policy` 审计；活跃策略引用的模型禁止直接停用或删除；单次请求发出后绝不跨供应商自动重发。评估报告见 [M7-11 多模型评估报告](../../examples/demos/m7-baseline/m7-11-multimodel-report.md)（复验命令 `node scripts/m7-11-eval.mjs`）。

## 底层通道切换 vs 后台多模型调度策略（操作流程）

系统将**底层执行通道（进程与密钥边界）**与**业务选模策略（运行时路由规则）**分为两层管理：

| 层级 | 配置载体 | 管什么 | 是否需要重启 |
| --- | --- | --- | --- |
| **底层执行通道** | 本地 `.env`（不入 Git）；正式环境见 [生产部署指南 §8.0](./production-deployment.md#80-正式环境如何配置与切换不依赖-git-中的-env)（K8s Secret + Helm Values，或服务器独立 env 文件） | `AI_MODEL_GATEWAY=go`、`CORE_AI_GATEWAY_KEY`、`CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`、`AI_STREAM_TEXT`、`AI_ROUTE_FASTPATH` | **需要**（切通道时执行一次） |
| **后台多模型调度策略** | Web 后台「模型配置 → 多模型调度策略」 | `default_only`（仅默认）、`task_role`（按路由/查询/生成/修复分工）、`weighted_pool`（2–8 个已启用模型按 1–100 权重分流及预计占比）、跨供应商显式授权 | **不需要**（保存即实时热生效） |

> 后台面板顶部会实时展示脱敏的**「当前生效通道」**（`Go 全量生效` / `双轨灰度` / `Python 兼容路径` / `生效状态待确认`）。若底层仍处于 `AI_MODEL_GATEWAY=python`，后台修改的多模型策略会持久化保存至 Core，但仅在底层切至 Go 网关或命中灰度流量后才会接管实际请求。

### 本地 Docker Compose 切换与手动验收流程

本地 `.env` 被 `.gitignore` 忽略，仅用于本机开发/测试（**不会**也不会提交至 Git）：

1. **初始化网关密钥**：在仓库根目录运行 `pnpm run init:auth`，自动为 `.env` 补生成 `CORE_AI_GATEWAY_KEY`（保留已有密钥与数据库配置，不轮换旧密钥）。
2. **开启 Go 网关开关**：在本地 `.env` 中配置：
   ```env
   AI_MODEL_GATEWAY=go
   CORE_DISABLE_LEGACY_MODEL_RESOLVE=1
   AI_STREAM_TEXT=1
   AI_ROUTE_FASTPATH=0
   ```
   （如需一并验证“无旧 `CORE_AI_KEY` 启动与导出”，可先备份原值后将 `.env` 中 `CORE_AI_KEY=` 留空，并直接执行第 3 步 `docker compose` 命令，不要再次运行 `init:auth`。）
3. **重建并启动服务**：
   ```powershell
   docker compose --env-file .env -f deploy/docker-compose.yml --profile full up -d --build --wait
   ```
4. **后台页面验收**：
   - 打开 `http://localhost:3000` →「模型配置 → 多模型调度策略」，确认顶部显示 **「当前生效通道：Go 大模型网关（全量生效）」**；此后在后台调整默认模型、按任务分工或加权分流池均实时热生效，无需再修改 `.env` 或重启容器。
   - 对默认模型点「测试连接」（`ProbeModel`），在 AI 助手依次验证流式澄清、ChatBI 统计、挂载导出按钮提案审批及点击「导出 Excel」下载合法 `.xlsx`。
   - 检查 Core 日志确认走 Go 网关且无旧接口调用：`docker logs forma-core-engine-1 --tail 60`（应看到 `core_model_gateway` / `core_model_attempt`，无 `core_model_resolve`，无明文密钥）。
5. **回退默认兼容路径**：将 `.env` 改回 `AI_MODEL_GATEWAY=python`、`CORE_DISABLE_LEGACY_MODEL_RESOLVE=0`（如曾清空则恢复 `CORE_AI_KEY`），重新执行 `docker compose --env-file .env -f deploy/docker-compose.yml --profile full up -d --wait`。
