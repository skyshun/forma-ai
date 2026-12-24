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
| `DELETE /api/models/:id` | 提交当前 version，删除非默认项 |

运行 `pnpm run test:models`。脚本使用独立 Docker 项目、无头 Chrome、两条回环地址和合成密钥，复用 [30 条确定性路由用例](../../examples/demos/ai-routing/)，随后检查模型连接、切换、重启、审计、脱敏和非管理员拒绝。临时项目结束后清理，不访问真实模型。

### 真实模型评测

在本机 Compose 管理员已配置并选择可用默认模型后，运行 `pnpm run eval:routing` 可评测 [M3-1 冻结输入](../../examples/demos/ai-routing/cases.json)。此命令会消耗 API 额度。评测使用独立 Docker 项目，仅读取本地 default 工作区在两个官方地址之一的已启用默认配置。加密的密钥随配置通过内存传递至隔离库，独立 Core 通过现有 .env 读取同一主密钥。隔离项目仅使用随机测试账号、合成提问与样例表，不复制真实用户或业务行。脚本结束时清理临时项目和卷。只在受信任的开发机运行。

评测关闭 SDK 自动重试，相邻模型请求至少间隔 13 秒，连续两次不可用时暂停。逐条结果写入仓库 `tmp/routes-*.jsonl`，包含配置 ID、模型 ID、版本、用例 ID、预期、实际、是否调用模型、耗时与上报用量。失败时保留已完成部分。需要补测时将环境变量 `FORMA_RESUME_REPORT` 设为上次报告文件名，保持相同配置及版本再运行，之后清除该变量。脚本复用 HTTP 200 的结果，意图不符仍标记为失败。请单独归档首次失败与最终结果，禁止记录密钥、令牌、原始供应商错误或客户数据。

[2026-12-23 默认模型实测](../../examples/demos/ai-routing/gemini-20261223.md)使用上述流程完成。
