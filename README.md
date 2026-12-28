<div align="center">

# Forma

**AI 原生、元数据驱动的企业级管理后台底座**  
**AI-Native, Metadata-Driven Enterprise Admin Platform**

对话提出变更 → 隔离预演与人工审批 → 统一引擎自动渲染标准界面 · 即时问答生成交互图表，高频动作一键固化

<p>
  <img src="https://img.shields.io/badge/Go-Core_Engine_%26_Model_Gateway-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go" />
  <img src="https://img.shields.io/badge/React_%2B_TypeScript-Metadata_Renderer-3178C6?style=flat-square&logo=react&logoColor=white" alt="React + TypeScript" />
  <img src="https://img.shields.io/badge/Python-FastAPI_AI_Orchestrator-3776AB?style=flat-square&logo=python&logoColor=white" alt="Python FastAPI" />
  <img src="https://img.shields.io/badge/Node.js-Hono_BFF-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js BFF" />
  <img src="https://img.shields.io/badge/PostgreSQL_16-pgvector-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL" />
  <a href="https://github.com/skyshun/forma-ai/actions/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/skyshun/forma-ai/verify.yml?style=flat-square&label=CI" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT" /></a>
</p>

[核心理念](#为什么是元数据驱动) · [系统架构](#系统架构) · [核心能力](#核心能力全景) · [3 分钟快速启动](#3-分钟快速启动docker-compose) · [文档导航](#文档导航)

</div>

---

## 为什么是“元数据驱动”？

传统“AI 直接生成业务源码再编译部署”的方案，在企业管理后台场景中极易遇到样式漂移、安全失控、越权操作和难以回滚的问题。**Forma** 采用 **Metadata-Driven + Human-in-the-Loop（元数据驱动 + 人工审批闭环）** 范式：

| 维度 | AI 直接生成源码 | **Forma（元数据驱动 + 强护栏治理）** |
| :--- | :--- | :--- |
| **变更产物** | 散落的页面代码、样式与 SQL | 严格受 Draft 7 校验的 **三层结构化 Schema（Data / View / Action）** |
| **安全边界** | AI 直接触达代码与数据库 | **AI 仅提交提案**：Go 引擎在独立预演库模拟 DDL、计算差异与风险，**必须经人工可信界面审批**才原子应用 |
| **界面一致性** | 每次生成风格不统一、难以维护 | 统一前端渲染引擎（Shadcn/ui + TanStack Table + React Hook Form）锁定设计规范 |
| **系统知识库** | 脆弱的代码级 RAG，易产生幻觉 | **Schema Registry 本身即结构化实时真相源**，零噪音、无漂移 |
| **故障降级** | 依赖大模型可用性 | **断开大模型不影响任何业务**：所有已发布菜单、CRUD、审批与导出照常运行 |

---

## 界面预览（Preview）

> 💡 截好 `docs/screenshots/` 下的 4 张图后取消下方注释即可展示。

<!--
| AI 助手对话建表与可信审批卡 | ChatBI 只读问答与 Generative UI 图表 |
| :---: | :---: |
| ![Copilot Proposal](docs/screenshots/copilot-proposal.png) | ![ChatBI Generative UI](docs/screenshots/chatbi-generative-ui.png) |
| **元数据自动渲染标准 CRUD 工作区** | **多模型路由与可视化视图配置器** |
| ![Metadata CRUD](docs/screenshots/metadata-crud.png) | ![Model Gateway](docs/screenshots/model-gateway-config.png) |
-->

---

## 系统架构

Forma 采用清晰的多语言分层架构，前端、BFF、核心事务引擎与 AI 编排通过冻结的 Protobuf / JSON Schema 契约协作：

```mermaid
flowchart LR
    Browser["Web Workspace<br/>(React · TypeScript · Shadcn/ui<br/>Metadata Renderer · Copilot SSE · Sandbox)"]

    subgraph Edge["BFF Layer (Node.js / Hono)"]
        BFF["REST & SSE Gateway<br/>Session Auth · Origin Guard · Canary Routing"]
    end

    subgraph Core["Core Engine & Model Gateway (Go)"]
        Engine["Registry · Proposal Preview · Atomic DDL<br/>Dynamic CRUD · RBAC · Field/Row Policy · Audit"]
        ModelGW["Go Model Gateway (M7)<br/>Multi-Provider · Encrypted Keys · Quota"]
        Outbox["Async Export Outbox & Plugin Worker"]
    end

    subgraph AI["AI Orchestrator (Python / FastAPI)"]
        Orchestrator["Intent Router · Structured Schema Gen<br/>ChatBI Query Planner · Sync/Async XLSX Worker"]
    end

    PG[("PostgreSQL 16 (pgvector)<br/>forma_sys + app_data<br/>forma_core / forma_readonly")]
    PreviewPG[("Preview PostgreSQL<br/>Isolated DDL Dry-Run (tmpfs)")]
    Redis[("Redis 7.4<br/>Cache · Session · Quota · Queue")]
    LLM["OpenAI / Gemini /<br/>Compatible LLM Providers"]

    Browser -->|HTTPS / SSE| BFF
    BFF -->|gRPC| Engine
    BFF -->|HTTP / SSE| Orchestrator
    Orchestrator -->|gRPC| Engine
    Orchestrator -->|gRPC / HTTP| ModelGW
    ModelGW -->|HTTPS| LLM
    Engine --> PG
    Engine --> PreviewPG
    Engine --> Redis
    Orchestrator --> Redis
```

---

## 核心能力全景

### 1. 对话驱动 Schema 变更与安全审批闭环
- **三层元数据协议**：分离 `Data`（表/字段/约束）、`View`（列表/表单/筛选/布局）与 `Action`（固化业务动作），版本化管理并支持一键回退。
- **隔离预演与原子 DDL**：新建与 Patch 提案均在独立 `preview-postgres` 预演库中验证 SQL、结构差异与风险评级，确认后由 Go Core Engine 原子执行。
- **可视化配置器**：除对话变更外，支持在 Web 端直接拖拽调整列顺序、显隐与控件映射，同样走预览审批与版本回退流程。

### 2. ChatBI 即时问答与 Generative UI
- **只读受限查询编译**：自然语言统计意图经 Go Core 校验编译，并在独立 `forma_readonly` 数据库连接池只读事务中执行（默认硬限 5 秒、500 行）。
- **流式生成式界面**：通过 Nginx + BFF SSE 通道实时展示工具状态与交互式 **数据表 / KPI 指标卡 / 柱状图**，支持断流查结果、取消释放上游资源与重连幂等。
- **多会话上下文隔离（M6）**：支持历史会话恢复、检索、续聊与提案回放，每次回放均按当前用户实时权限复核。

### 3. 多模型配置与 Go 高性能大模型网关（M3-1a & M7）
- **后台零重启多模型管理**：在「系统管理 → 模型配置」动态接入 OpenAI、Gemini 或任意 OpenAI 兼容接口，API Key 静态加密存储、日志/审计自动脱敏。
- **Go / Python 双路径推理网关**：支持平滑切换至 Go Core `ModelGatewayService`，内置多副本 Redis 配额协调、Canary 灰度路由与 A/B/C 基准压测脚本。

### 4. 企业级权限、策略与严苛 AI 红线（M4-2 & M5）
- **细粒度治理**：字段级读写控制、敏感字段自动脱敏、行级过滤与**双人审批机制**（拒绝自批，角色变更后旧授权立即失效）。
- **不可逾越的 AI 护栏**：AI **永远不得**直接或间接修改管理员/超级管理员权限；账号与授权写入严格隔离在人工独立管理流程内，未显式声明的能力默认禁止 AI 调用。

### 5. 插件生态与同步/异步数据导出
- **前后端双隔离插件**：后端提供隔离 Worker SDK 与 Webhook 出站白名单（含 [`examples/plugins/customer-sync/`](./examples/plugins/customer-sync/)）；前端自定义视图运行在独立源 `iframe` + CSP 沙箱中（含 [`examples/plugins/customer-kanban/`](./examples/plugins/customer-kanban/)）。
- **零公式注入 XLSX 导出**：支持固化按钮触发同步导出（上限 5000 行禁止静默截断）与大表异步 Outbox 导出（支持重试、权限复核与过期清理）。

### 6. 云原生生产交付与全链路验收
- **Docker Compose & Kubernetes Helm Chart**：内置 [`deploy/helm/forma/`](./deploy/helm/forma/)（`pre-install/pre-upgrade` 迁移 Hook、最小凭据隔离、PDB、NetworkPolicy、关闭 SSE 缓冲的 Ingress 与 Prometheus 告警规则）。
- **多语言契约门禁 CI**：GitHub Actions 自动执行 `buf breaking` 破坏性检查、Go `-race` 并发测试、Python `pytest`、Playwright 浏览器验收与完整镜像构建。

---

## 3 分钟快速启动（Docker Compose）

### 环境要求
- Node.js `>= 20.19` & pnpm `10.x`
- Docker Desktop / Docker Engine（支持 Docker Compose v2）

### 1. 一键初始化密钥并启动全栈服务

```bash
git clone https://github.com/skyshun/forma-ai.git
cd forma-ai

# 自动生成本地 .env 与开发态认证密钥，并构建启动 6 个容器服务（含自动迁移）
pnpm run up:full
```

> **仅预览前端组件（无需启动后端与数据库）**：安装前端依赖后启动 Web，访问 `http://localhost:3000/?preview=1` 即可免后端体验元数据组件库。

### 2. 初始化首个管理员账号（仅空库执行一次）

```bash
# Linux / macOS（密码长度 12~72 字节，通过 stdin 安全传入）
printf '%s\n' 'YourStrongPass123!' | \
  docker compose --env-file .env -f deploy/docker-compose.yml --profile full \
  exec -T -e FORMA_OPERATOR_EMAIL=admin@example.com -e FORMA_ADMIN_FIELD_KEYS=customers.phone \
  core-engine /core-engine bootstrap-admin
```

*(Windows PowerShell 交互式初始化命令详见 [Windows 本地调试指南](./docs/guides/local-debug.md)。)*

### 3. 登录体验核心闭环

打开浏览器访问 **<http://localhost:3000/>** 并使用管理员账号登录：
1. **无模型也能跑通元数据引擎**：进入「变更提案 → 导入草稿」，选择 [`examples/schemas/customer/data.json`](./examples/schemas/customer/data.json)，点击「提交预演 → 批准并应用」，立即生成客户管理表与全套 CRUD 页面。
2. **接入大模型体验 AI Copilot**：进入「系统管理 → 模型配置」添加 OpenAI / Gemini 兼容 API Key 并设为默认模型，即可在右侧「AI 助手」中体验对话建表、ChatBI 统计出图与固化导出按钮。

---

## 仓库目录结构

```text
forma-ai/
├── apps/
│   ├── web/                     # React + TypeScript 元数据渲染引擎、可视化配置器、Copilot SSE 与视图沙箱
│   └── bff/                     # Node.js (Hono) BFF 网关、会话认证、REST/SSE 代理与灰度路由
├── services/
│   ├── core-engine/             # Go 核心引擎（Registry、DDL 预演事务、动态 CRUD、RBAC/策略、Model Gateway）
│   └── ai-orchestrator/         # Python (FastAPI) AI 意图路由、Schema 结构化生成、ChatBI 与导出 Worker
├── packages/                    # 共享包 @forma-ai/schema、@forma-ai/ui 等
├── contracts/                   # 跨语言 Protobuf & JSON Schema 契约（单一真相源）
├── deploy/                      # Docker Compose、PostgreSQL 初始化脚本与 Kubernetes Helm Chart
├── examples/                    # 客户/订单三层 Schema、插件样例（Kanban / Sync）与 M3/M7 验收基线报告
├── docs/                        # 架构决策 ADR、系统表、三层协议规范与全套操作指南
└── scripts/                     # 契约生成、端到端验收测试与发布演练脚本
```

---

## 常用验证命令

```bash
pnpm run check:contracts         # 校验 Protobuf / JSON Schema 跨语言契约一致性
pnpm run build && pnpm run test  # 全包构建与单元测试
pnpm run test:dual               # 无模型双资源（客户/订单）元数据渲染与权限验收
pnpm run test:mvp                # 固定模型响应完整 MVP 回归（含 Go 并发/锁超时/回滚与 7 步 CRM 剧本）
pnpm run test:policies           # 字段/行策略与双人审批集成测试
pnpm run test:sandbox            # Web 自定义视图独立源 iframe 沙箱隔离验收
pnpm run test:permissions        # M5 后台用户与权限管理端到端验收
pnpm run test:model-gateway      # M7 Go 大模型网关端到端验证
pnpm run check:helm              # Kubernetes Helm Chart 模板校验
```

---

## 文档导航

- **架构与设计**：[完整文档索引](./docs/README.md) · [架构决策 ADR (001–010)](./docs/architecture/decisions.md) · [三层协议规范](./docs/protocols/schema-spec.md) · [系统表与事务设计](./docs/architecture/system-tables.md)
- **路线图与验收**：[实施路线图与台账](./docs/roadmap.md) · [M3-6 MVP 验收报告](./examples/demos/mvp-acceptance/) · [M7 Go 网关压测与决策报告](./examples/demos/m7-baseline/m7-09-abc-decision-report.md)
- **开发与部署**：[Windows 本地调试](./docs/guides/local-debug.md) · [本地开发指南](./docs/guides/local-development.md) · [模型配置指南](./docs/guides/model-settings.md) · [生产部署与 Helm SOP](./docs/guides/production-deployment.md) · [插件开发指南](./docs/guides/plugin-development.md)

---

## 安全与许可

- 安全设计红线与漏洞披露流程见 [SECURITY.md](./SECURITY.md)。
- 参与贡献请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。
- 本项目基于 [MIT License](./LICENSE) 开源。
