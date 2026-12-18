# Forma — AI 原生元数据驱动管理后台产品与架构设计规格书

> **文档用途**：本文档为 **Forma**（AI 原生通用管理后台底座）的核心产品定义、技术架构基准与仓库工程规范，用于指导后续的需求拆解、模块设计、数据库建模与项目实施排期。

## 0. 品牌与开源仓库规划（Brand & Repo Strategy）

为兼顾早期开源冷启动、开发者体验与未来多生态扩展，采用**品牌名与组织名解耦**的架构：

* **对外品牌名**：**Forma**（寓意“对话塑形，自动生成万物界面”）。
* **GitHub Organization**：`github.com/forma-ai`
  * 主核心仓库：`github.com/forma-ai/forma`（采用 Monorepo 管理核心前后端与引擎）
  * 未来扩展仓库：`github.com/forma-ai/plugins`（官方动作插件市场）、`github.com/forma-ai/docs`（独立文档站）
* **包命名规范**：NPM 包统一使用 `@forma-ai/*`（如 `@forma-ai/schema`、`@forma-ai/ui`），CLI 工具简称为 `forma`（如 `npx create-forma`）。

---

## 1. 项目愿景与核心范式

### 1.1 项目目标

打造一款面向未来、主打 AI 交互创新、具备**产品化与开源潜力**的“AI 基建级”通用管理后台底座。用户通过内置 AI 聊天窗口输入自然语言指令，即可完成从**数据库表/字段创建 -> 标准化界面自动生成 -> 业务功能（如数据查询、Excel 导出）动态挂载**的全链路操作，同时具备极强的底层扩展能力以适配未来演进。

### 1.2 核心架构范式：元数据驱动 + AI Agent 编排

本项目**严禁**让 AI 直接生成传统业务源码并走编译部署流程，而是采用 **Metadata-Driven（元数据驱动）** 范式：

1. **AI 不碰基础样式与骨架代码**：85% 的标准管理界面由 AI 输出符合规范的 **JSON Schema（元数据协议）** 驱动。
2. **统一渲染引擎**：前端通过标准渲染引擎解析 JSON Schema，将页面布局、间距、交互死死锁在设计规范内，确保全局界面**美观、简约、专业且高度统一**。
3. **自闭环知识库**：系统的元数据注册中心（Schema Registry）本身就是实时、精准、无噪音的结构化知识库，AI 随时读取即可全盘掌握当前系统的所有表结构、字段、页面布局与可用功能，无需维护脆弱的代码级 RAG 知识库。

---

## 2. 核心业务场景拆解

系统在底层必须严格区分以下两类交互机制：

### 2.1 即时问答与临时操作（ChatBI / Copilot 场景）

* **典型指令**：“查询最近一周所有登录人数”、“统计本月各渠道订单总额”。
* **实现机制**：不生成持久化页面。AI 通过 **Tool Calling / MCP** 或 **Text-to-SQL** 调用只读查询接口，前端通过 **Generative UI（生成式 UI）** 将返回的 JSON 数据直接在对话流中实时渲染为可交互的标准图表、指标卡或数据表格。

### 2.2 结构变更与功能固化（Low-Code 引擎场景）

* **典型指令**：“创建一个客户管理表，包含姓名、手机号、状态字段并生成管理界面”、“帮我给当前列表增加一个导出 Excel 表格数据的功能”。
* **实现机制**：
  * **数据层变更**：AI 生成数据模型 Schema -> 触发审批流 -> 后端执行事务性 DDL 建表/改表。
  * **视图层生成**：系统根据数据字段自动映射默认视图 Schema（表格列、搜索栏、新增/编辑表单），也支持用户通过可视化面板手动微调字段配置。
  * **动作层固化**：增加“导出 Excel”功能时，AI 不是在聊天框吐出文件链接，而是**修改当前页面的 Action Schema**，在界面右上角永久挂载一个标准化的“导出 Excel”按钮，供后续高频点击使用。

---

## 3. 混合技术栈架构设计（React/TS + Go + Python）

为兼顾**AI 交互前沿生态、前后端契约一致性、核心网关高并发稳定性、以及 AI 编排与复杂数据处理能力**，本项目采用三语言协同的微服务/分层架构，各司其职、边界清晰：

### 3.1 前端与 BFF 层：全栈 TypeScript (React + Node.js)

* **前端渲染与 AI 交互层（已锁定）**：
  * **核心技术栈**：**React + TypeScript + Tailwind CSS + Shadcn/ui + TanStack Table + React Hook Form**。
  * **AI 交互基建**：原生适配 **Vercel AI SDK** 等前沿 React AI 生态，支持流式 Generative UI 渲染、对话内嵌交互式审批卡片（Schema Diff Preview）以及多步工具调用状态展示。
  * **核心职责**：动态表格/表单 Schema 渲染引擎、Generative UI 对话流组件、字段可视化配置器、以及面向 15% 定制需求的浏览器端沙箱组件渲染。
* **Node.js BFF（Backend for Frontend）层**：
  * 核心职责：基于 **TypeScript + Zod** 维护前后端同构的 Schema 契约校验；承接前端 SSE 流式对话代理；管理前端视图插件与组件注册表。

### 3.2 核心引擎底座：Go

* **核心职责**：
  * **API 网关与安全**：统一鉴权、细粒度 RBAC 权限控制（精确到表、字段与按钮级权限）、操作审计日志。
  * **元数据注册中心（Schema Registry）**：高并发读写与缓存所有数据模型、视图配置、动作插件的元数据。
  * **动态 CRUD 与 DDL 引擎**：根据元数据动态生成并执行安全的增删改查接口；负责 PostgreSQL 的动态建表/改表事务执行、Migration 版本快照管理与一键回滚。

### 3.3 AI 编排与数据服务：Python (FastAPI)

* **核心职责**：
  * **AI Agent 编排层**：基于 LangGraph / MCP 实现意图识别（区分 ChatBI 查询 vs 结构变更）、多步工具调用、以及基于 Zod/Pydantic 规范的 Structured Outputs（结构化 Schema 生成）。
  * **Text-to-SQL 引擎**：结合 Schema Registry 上下文生成只读 SQL，并内置语法校验与自纠错机制。
  * **重度数据处理服务**：利用 `Pandas`、`OpenPyXL` 等成熟库，承接复杂数据清洗、多维度统计聚合以及带样式/公式的复杂 Excel 导出任务。

### 3.4 数据与基础设施层

* **主数据库**：**PostgreSQL**（强依赖其 `JSONB` 高效索引、支持 **DDL 事务回滚**、以及 `pgvector` 向量检索能力）。
* **缓存与消息**：**Redis**（元数据热缓存、异步导出任务队列、会话上下文状态）。

---

## 4. 开源级 Monorepo 目录结构与核心模块划分

为解决多语言（TS + Go + Python）协同开发、契约同步与一键部署难题，主仓库 `github.com/forma-ai/forma` 采用 **Monorepo + 统一契约层（Contracts）** 的工程结构：

```text
forma/
├── apps/                           # 独立可部署的应用层
│   ├── web/                        # React + Tailwind + Shadcn/ui 管理后台前端
│   │   ├── src/
│   │   │   ├── engine/             # 元数据 Schema 渲染引擎（表格/表单/布局骨架）
│   │   │   ├── copilot/            # AI 对话流、Generative UI 卡片、Schema Diff 审批组件
│   │   │   ├── sandbox/            # 15% 定制化前端逃生舱沙箱渲染器
│   │   │   └── configurator/       # 字段与视图可视化微调面板
│   └── bff/                        # Node.js (Fastify/Hono) BFF 层，处理 SSE 流与 Zod 校验
│
├── services/                       # 后端核心微服务
│   ├── core-engine/                # Go 核心引擎（API 网关、RBAC、Schema Registry、动态 DDL/CRUD）
│   │   ├── cmd/server/             # 服务入口
│   │   └── internal/
│   │       ├── gateway/            # 鉴权、限流、审计日志
│   │       ├── registry/           # 元数据注册中心与 Redis 缓存
│   │       ├── ddl/                # PostgreSQL 事务性建表/改表、版本快照与回滚
│   │       └── crud/               # 动态元数据驱动的 CRUD 执行器
│   └── ai-orchestrator/            # Python (FastAPI) AI 编排与数据服务
│       ├── app/
│       │   ├── agents/             # LangGraph / MCP 意图路由与多步工具编排
│       │   ├── text2sql/           # 只读 SQL 生成与自纠错引擎
│       │   └── data_worker/        # Pandas / OpenPyXL 复杂统计与 Excel 导出服务
│
├── packages/                       # 跨端共享的内部 NPM 包（pnpm workspace）
│   ├── schema/                     # @forma-ai/schema：三层 JSON Schema 的 Zod 定义与类型导出
│   ├── ui/                         # @forma-ai/ui：基于 Shadcn/ui 封装的标准业务组件库
│   └── plugin-sdk/                 # @forma-ai/plugin-sdk：面向开源社区的动作/视图插件开发 SDK
│
├── contracts/                      # 跨语言契约（Single Source of Truth）
│   ├── proto/                      # gRPC Protobuf 定义（Go <-> Python <-> BFF 内部通信）
│   └── json-schema/                # 由 @forma-ai/schema 自动导出的标准 JSON Schema（供 Go/Python 校验）
│
├── deploy/                         # 部署与基础设施即代码
│   ├── docker-compose.yml          # 一键本地拉起全套服务（PG + Redis + Go + Python + BFF + Web）
│   └── helm/                       # 生产环境 K8s 部署模板
│
├── pnpm-workspace.yaml             # TS/JS 工作区配置
├── Makefile                        # 统一的多语言构建、契约生成与启动指令（如 make dev, make gen-contracts）
└── README.md
```

---

## 5. 核心元数据协议（三层 Schema 抽象）

整个系统的流转围绕以下三层标准 JSON Schema 展开，并为未来的插件市场与开源生态提供标准扩展点：

1. **Data Schema（数据模型层）**：定义表名、字段名、数据类型、约束（必填/唯一）、关联关系（1:1, 1:N）及字段级权限。
2. **View Schema（视图布局层）**：定义统一页面骨架中的搜索栏字段、表格展示列、列宽/格式化规则、表单分组与 Shadcn/ui 组件映射类型。
3. **Action Schema（动作插件层）**：定义页面级与行级操作按钮（如 `create`、`edit`、`delete`、`export_excel`、`custom_webhook`），支持通过标准化插件协议进行热插拔扩展。

---

## 6. 产品设计的三条安全红线与扩展边界（Guardrails）

1. **数据库变更必须“沙箱预览 + 人工审批”**
   * 严禁 AI 直接对生产数据库执行 `ALTER TABLE` 或 `DROP` 操作。
   * 必须先在 React 对话流中生成 **Schema Diff 变更预览卡片**，展示新增/修改/删除的字段及潜在影响，经管理员点击确认后，由 Go 引擎通过事务执行并自动留存版本快照，支持一键回滚。
2. **对话与高频操作解耦**
   * 对话框负责“探索、创建与修改配置”，标准页面负责“日常高频业务处理”。所有通过 AI 新增的功能必须能沉淀为页面上的标准 UI 控件。
3. **预留“双端逃生舱（Escape Hatch）”机制**
   * 元数据配置解决 85% 的标准需求；针对剩余 15% 的定制化复杂场景：
     * **后端逃生舱**：支持通过标准插件接口或安全沙箱脚本注册自定义 Function 到 Action 库。
     * **前端逃生舱**：依托 React + Tailwind 的大模型高准确率优势，未来支持 AI 生成隔离的自定义 React 视图组件（如复杂定制看板），并在安全沙箱中动态加载，彻底打破低代码天花板。

---

## 7. 行业参考标杆

* **NocoBase**：纯数据模型驱动、微内核插件化架构设计参考。
* **Directus**：无头数据平台、根据数据库表自动生成管理界面与 API 的交互参考。

---

## 8. 下游规划任务指令（供需求拆解与实施规划使用）

请基于以上 **Forma (`github.com/forma-ai/forma`)** 的产品定义、Monorepo 工程结构与 `React (Tailwind + Shadcn/ui) + Node.js BFF + Go + Python + PostgreSQL` 混合架构，为我输出一份**可直接落地的项目需求拆解与实施方案**，需包含以下内容：

1. **系统整体架构图与服务间通信协议**（明确 `apps/web`、`apps/bff`、`services/core-engine`、`services/ai-orchestrator` 四层之间的 REST / gRPC / SSE 边界与 `contracts/` 同步机制）。
2. **MVP（最小可行性产品）阶段划分与功能清单**（建议分为 Phase 1 元数据底座与 React Schema 渲染引擎、Phase 2 AI 对话建表与 Generative UI ChatBI、Phase 3 插件体系/复杂导出与细粒度权限完善）。
3. **核心系统表设计**（Schema Registry、Migration 版本快照、RBAC 权限、插件注册表、AI 会话与审批流相关表结构）。
4. **三层 JSON Schema 的详细字段规范示例**（给出一个“客户管理表 + 导出 Excel 按钮”的完整三层 Schema 示例）。
5. **关键技术风险点与应对方案**（如多语言联调成本、动态 DDL 锁表风险、AI 幻觉导致 Schema 校验失败的重试机制、以及未来前后端插件沙箱的安全隔离方案）。