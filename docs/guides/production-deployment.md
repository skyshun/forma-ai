# Forma 生产部署与运维演练指南（M4-5）

本指南面向平台与运维工程师，覆盖 Forma 在 Kubernetes（Helm）环境下的生产部署拓扑、凭据隔离、数据库迁移与回退、备份与灾难恢复、密钥轮换、Prometheus 告警与降级处置，以及自动化发布验收脚本。

## 1. 生产架构与凭据边界

Forma 由四个无状态应用服务与两类外部托管基础设施组成：

| 组件 | 副本建议 | 探针与端口 | 持有凭据（最小权限） |
| --- | --- | --- | --- |
| `migrate`（Helm pre-install/pre-upgrade Job） | 单次任务（`backoffLimit: 1`） | 退出码 0 | 仅 `CORE_MIGRATION_DATABASE_URL` |
| `core-engine` | `>= 2`（配 PDB） | HTTP `:8080` `/healthz` & `/readyz`，gRPC `:50051` | `JWT_ED25519_SEED`、`CORE_BFF_KEY`、`CORE_AI_KEY`、`CORE_MODEL_KEY`、`CORE_DATABASE_URL`（`forma_core`）、`CORE_READONLY_DATABASE_URL`（`forma_readonly`）、`CORE_PREVIEW_DATABASE_URL`、`REDIS_URL`（**禁止**持有迁移高权串或明文 `LLM_API_KEY`） |
| `bff` | `>= 2`（配 PDB） | HTTP `:3001` `/healthz` | 仅 `CORE_BFF_KEY`（**零数据库凭据**） |
| `ai-orchestrator` | `>= 2`（配 PDB） | HTTP `:8000` `/healthz` | 仅 `CORE_AI_KEY`、`REDIS_URL`（**零数据库凭据**，挂载有界 `emptyDir` `/tmp/forma-exports`） |
| `web` | `>= 2`（配 PDB） | HTTP `:3000` `/` | **零密钥**（Nginx 安全头 + CSP + 反向代理 `/api`） |

> **关键约束**：业务主库 PostgreSQL 16（含 `pgvector`）、独立预演库 `preview-postgres` 与 Redis 7.4 建议在生产环境采用高可用托管实例，所有密钥必须通过 External Secrets / Vault / SealedSecrets 注入 `secrets.existingSecret`，禁止写入 Git 或 `values.yaml`。

## 2. Helm 部署与校验

Chart 位于 [deploy/helm/forma](../../deploy/helm/forma/)，默认启用：
- `pre-install,pre-upgrade` 迁移 Hook（[migration-job.yaml](../../deploy/helm/forma/templates/migration-job.yaml)）；
- 非 root、只读根文件系统、`allowPrivilegeEscalation: false`、`seccompProfile: RuntimeDefault`；
- 关闭 SSE 缓冲的 Ingress（`nginx.ingress.kubernetes.io/proxy-buffering: "off"`）；
- 最小权限 `NetworkPolicy`（仅允许 `bff` / `ai-orchestrator` 访问 `core-engine:50051`，仅允许 `bff` 访问 `ai-orchestrator:8000`）；
- `PodDisruptionBudget` 与 `PrometheusRule` 告警清单。

```bash
# 1. 静态检查与模板渲染校验（自动验证 K8s 资源清单与凭据隔离边界）
pnpm run check:helm

# 2. 创建运行期 Secret（生产环境由 Vault / External Secrets 同步）
kubectl -n forma-prod create secret generic forma-runtime-secrets \
  --from-literal=JWT_ED25519_SEED="$(openssl rand -hex 32)" \
  --from-literal=CORE_BFF_KEY="$(openssl rand -hex 32)" \
  --from-literal=CORE_AI_KEY="$(openssl rand -hex 32)" \
  --from-literal=CORE_MODEL_KEY="$(openssl rand -hex 32)" \
  --from-literal=CORE_MIGRATION_DATABASE_URL="postgres://..." \
  --from-literal=CORE_DATABASE_URL="postgres://forma_core:..." \
  --from-literal=CORE_READONLY_DATABASE_URL="postgres://forma_readonly:..." \
  --from-literal=CORE_PREVIEW_DATABASE_URL="postgres://forma_preview:..." \
  --from-literal=REDIS_URL="redis://..."

# 3. 原子安装或升级（迁移失败时自动阻断发布）
helm upgrade --install forma deploy/helm/forma \
  --namespace forma-prod --create-namespace \
  -f values-prod.yaml --atomic --timeout 5m
```

## 3. 迁移、发布与回退 SOP

1. **系统表迁移**：`helm upgrade` 触发 `migrate` Job 执行 `/core-engine migrate`，按顺序幂等应用 `0001`–`0009` 迁移并校验校验和。迁移失败时 Pod 不会滚动替换。
2. **应用版本回退**：执行 `helm rollback forma <REVISION> --wait` 回退镜像与配置（系统表遵循向前兼容增量迁移，不执行破坏性 `DROP TABLE`）。
3. **业务元数据回退**：在工作区或经 `POST /api/resources/:resource/rollback-proposals` 基于历史版本生成新的回退提案，经人工（或 M4-2 双人）审批后发布为递增的新版本（例如从 v2 回退 v1 发布为 v3），原业务列数据与审计历史完整保留。

## 4. 备份与灾难恢复（RPO / RTO）

- **建议目标**：托管 PostgreSQL 开启连续 WAL 归档（PITR）+ 每日逻辑全量快照（`pg_dump -Fc`），目标 **RPO ≤ 5 分钟、RTO ≤ 30 分钟**；定期在隔离环境执行还原演练，未经恢复演练不得宣布生产就绪。
- **逻辑备份**：
  ```bash
  pg_dump -h "$PGHOST" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -n forma_sys -n app_data -Fc -f forma-$(date +%Y%m%d%H%M).dump
  ```
- **恢复步骤**：
  1. 暂停写入流量（缩容 `core-engine` 或切换维护模式）；
  2. 在目标库（已通过初始化脚本建立 `forma_core` / `forma_readonly` 角色）执行 `pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --exit-on-error <backup.dump>`（**禁止传 `--no-owner`**，以保留 `forma_sys` 归属 `forma_admin`、`app_data` 及业务表归属 `forma_core` 的最小权限边界）；
  3. 执行 `/core-engine migrate` 确认系统迁移版本一致；
  4. 恢复 `core-engine` 副本，确认 `/readyz` 返回 `200`，核对最新 Schema 版本、业务行数与 `sys_audit_logs`。

## 5. 密钥轮换 SOP

| 密钥 | 影响面 | 轮换步骤 |
| --- | --- | --- |
| `JWT_ED25519_SEED` | 所有已签发人类 JWT 与委托令牌立即失效 | 更新 Secret 后滚动重启 `core-engine`；旧 Cookie/JWT 立即返回 `401`，用户重新登录即恢复 |
| `CORE_BFF_KEY` | BFF ↔ Core gRPC 鉴权 | 更新 Secret 后同步滚动重启 `core-engine` 与 `bff` |
| `CORE_AI_KEY` | AI Orchestrator ↔ Core gRPC 鉴权 | 更新 Secret 后同步滚动重启 `core-engine` 与 `ai-orchestrator` |
| `CORE_MODEL_KEY` | `sys_models` 加密主密钥 | 在维护窗口使用新密钥重加密模型凭据或重新保存模型配置后滚动重启 `core-engine` |

## 6. 告警规则与降级策略

[prometheusrule.yaml](../../deploy/helm/forma/templates/prometheusrule.yaml) 内置 5 条核心告警：

1. **`FormaCoreNotReady`（Critical）**：`core-engine` `/readyz` 连续失败 1 分钟（PostgreSQL 或 Redis 异常）。
   - **Redis 故障降级**：`/readyz` 触发告警，但 Core 自动回退直查 PostgreSQL，所有授权与 CRUD 读/写继续正常运行；恢复 Redis 后 `/readyz` 自动回到 `200`。
   - **PostgreSQL 故障**：Core `/healthz` 保持 `200`（避免无意义 CrashLoop），`/readyz` 切为 `503` 摘除流量；待主库切换或恢复后自动就绪。
2. **`FormaAiOrchestratorDegraded`（Warning）**：`ai-orchestrator` 可用副本为 0。
   - **降级表现**：Copilot / 问答 / 异步导出明确返回 `502`/`503` 提示 AI 不可用（禁止静默切换 Stub），而 Web + BFF + Core 标准页面与 CRUD 增删改查完全不受影响。
3. **`FormaBffUnavailable`（Critical）**、**`FormaMigrationJobFailed`（Critical）**、**`FormaHighHttp5xxRate`（Warning）**。

## 7. 一键自动化发布验收演练

在具备 Docker 的环境中运行：

```bash
pnpm run test:release
```

脚本 [scripts/release-acceptance.mjs](../../scripts/release-acceptance.mjs) 会自动执行：
0. Helm `lint --strict` + `template --strict` 与 18 份 K8s 资源清单及凭据边界校验；
1. 隔离全栈部署 + 9 份迁移落库与重复执行幂等性；
2. `customers` v1 → v2 停用列 → 回退发布 v3 与历史列值保留；
3. `pg_dump -Fc` 全量备份 → 破坏性删除 `forma_sys`/`app_data` → `pg_restore` 还原并核对业务数据；
4. `JWT_ED25519_SEED` / `CORE_BFF_KEY` / `CORE_AI_KEY` 轮换 → 旧会话立即 `401` → 重新登录恢复访问；
5. PostgreSQL 停机触发 `/readyz` 失败与恢复；
6. Redis 停机降级直读 PG（CRUD `200`）+ AI 停机返回 `502`/`503` 且标准 CRUD 写入 `201` 不中断。

## 8. M7 Go 模型网关灰度切换、监控与回退 SOP

完整 A/B/C 同构实测与决策依据见 [M7-09 对照报告](../../examples/demos/m7-baseline/m7-09-abc-decision-report.md) 与 [M7-10 G12 发布决策书](../../examples/demos/m7-baseline/m7-10-g12-release-decision.md)。

### 8.0 正式环境如何配置与切换（不依赖 Git 中的 `.env`）

`.env` 仅用于本地开发且被 `.gitignore` 忽略，**正式环境严禁通过提交 `.env` 到 Git 传递配置或密钥**。底层通道切换（Python ↔ Go）与后台多模型策略（`default_only` / `task_role` / `weighted_pool`）职责分离：**底层通道按部署方式切换一次，切换完成后后台多模型调度策略均实时热生效、无需重启**。

#### 方式 A：Kubernetes + Helm（生产推荐）

- **密钥（严禁入 Git）**：通过运维平台、External Secrets / Vault 或 `kubectl` 维护独立的 Kubernetes Secret（`secrets.existingSecret=forma-prod-secrets`）。切换 Go 网关前，先往该 Secret 注入独立 32 字节 Hex 密钥 `CORE_AI_GATEWAY_KEY`：
  ```bash
  # 生成独立 32 字节 Hex 密钥（仅写入集群 Secret，不落盘至代码库）
  GW_KEY=$(openssl rand -hex 32)
  kubectl -n forma-prod patch secret forma-prod-secrets \
    --type merge -p "{\"stringData\":{\"CORE_AI_GATEWAY_KEY\":\"${GW_KEY}\"}}"
  ```
- **非敏感开关（可安全入 Git 或 CI/CD 参数）**：维护独立的生产 values 覆盖文件（例如 `values-prod.yaml`，不含任何密钥）或通过 `helm upgrade --set` 渲染进 ConfigMap，触发平滑滚动更新：
  ```bash
  # 示例：阶段 1a 隔离账号灰度
  helm upgrade --install forma deploy/helm/forma -n forma-prod -f values-prod.yaml \
    --set secrets.existingSecret=forma-prod-secrets \
    --set aiOrchestratorCanary.enabled=true \
    --set config.bffAiCanaryUserIds="<isolated_user_id>" \
    --set config.bffAiCanaryPercent=0

  # 示例：阶段 2 全量切流 + 撤销旧 ResolveModel（Core/AI 均不再引用 CORE_AI_KEY）
  helm upgrade --install forma deploy/helm/forma -n forma-prod -f values-prod.yaml \
    --set secrets.existingSecret=forma-prod-secrets \
    --set config.aiModelGateway=go \
    --set secrets.useAiGatewayKey=true \
    --set aiOrchestratorCanary.enabled=false \
    --set config.bffAiCanaryUserIds="" \
    --set config.bffAiCanaryPercent=0 \
    --set config.coreDisableLegacyModelResolve=1
  ```
- 全量 Pod 滚动就绪并验证探测、CRUD、审批与 Excel 导出正常后，即可从 `forma-prod-secrets` 中删除已退出的 `CORE_AI_KEY`：
  ```bash
  kubectl -n forma-prod patch secret forma-prod-secrets \
    --type json -p '[{"op":"remove","path":"/data/CORE_AI_KEY"}]'
  ```

#### 方式 B：Linux 单机 / 虚拟机 Docker Compose 部署

- 在服务器仓库目录之外单独存放运维环境文件（例如 `/etc/forma/forma.env`，权限 `chmod 600`、属主仅部署账号，绝不提交至 Git；或由 CI/CD Secrets 在发布时下发）。
- 切换 Go 网关时，在 `/etc/forma/forma.env` 补充 `CORE_AI_GATEWAY_KEY`（`openssl rand -hex 32`）并更新：
  ```env
  AI_MODEL_GATEWAY=go
  CORE_DISABLE_LEGACY_MODEL_RESOLVE=1
  AI_STREAM_TEXT=1
  AI_ROUTE_FASTPATH=0
  ```
- 执行重建与平滑更新（读取宿主机独立 env 文件，不依赖仓库内 `.env`）：
  ```bash
  docker compose --env-file /etc/forma/forma.env \
    -f deploy/docker-compose.yml --profile full up -d --build --wait
  ```
- 全量切流并验证导出、CRUD、探测正常后，可从 `/etc/forma/forma.env` 移除旧 `CORE_AI_KEY` 并再次执行 `up -d --wait` 使容器环境彻底不再持有旧键。此后在 Web 后台「模型配置 → 多模型调度策略」页面确认顶部显示「Go 大模型网关（全量生效）」，日常选模策略调整均直接热生效。

### 8.1 分阶段灰度与全量切流

1. **阶段 0（兼容契约部署，默认保持 Python B 组）**：
   - 保持 `config.aiModelGateway="python"`、`config.coreDisableLegacyModelResolve="0"`、`secrets.useAiGatewayKey=false`，先升级 `core-engine`、`ai-orchestrator` 与 `bff` 镜像，验证普通 CRUD、默认模型、连接测试与 `m7_trace` 日志正常。
2. **阶段 1（隔离账号 → 稳定用户分组灰度切至 Go 网关）**：
   - 在 `existingSecret` 中注入独立 32 字节 Hex 密钥 `CORE_AI_GATEWAY_KEY`（不得与 `CORE_AI_KEY`/`CORE_BFF_KEY`/`CORE_MODEL_KEY`/`JWT_ED25519_SEED` 重复）。
   - **子阶段 1a（隔离账号白名单）**：启用独立灰度池并仅放行指定隔离测试账号：
     `--set aiOrchestratorCanary.enabled=true --set config.bffAiCanaryUserIds="<isolated_user_id>" --set config.bffAiCanaryPercent=0`（灰度 Pod 自动强制 `AI_MODEL_GATEWAY=go` 且**仅挂载 `CORE_AI_GATEWAY_KEY`**、绝不挂载 `CORE_AI_KEY`；单轮对话钉死在单一通道、绝不双发）。
   - **子阶段 1b（稳定用户分组扩量）**：按 `10 → 25 → 50 → 100` 阶梯递增 `--set config.bffAiCanaryPercent=<N>`（BFF 按 `sha256("forma:m7:canary:" + userId) % 100` 确定性分桶，同一用户跨轮稳定命中同一通道）。
   - 每阶段按 `m7_trace` 的 `ai_lane="canary"` 切片核对：`core_model_attempt` 正常、灰度流量 `core_model_resolve == 0`、G06/G10 撤权生效、非预期失败率 ≤ 1%、伴随普通 CRUD P95 稳定。完整隔离全栈演练见 [M7 四阶段灰度演练报告](../../examples/demos/m7-baseline/m7-canary-drill-report.md)（复验命令 `node scripts/m7-canary-drill.mjs`）。
3. **阶段 2（全量切流与撤销旧密钥下发接口）**：
   - 灰度池稳定运行后，将主池切换为全量 Go 网关并下线独立灰度池：`--set config.aiModelGateway=go --set secrets.useAiGatewayKey=true --set aiOrchestratorCanary.enabled=false --set config.bffAiCanaryUserIds="" --set config.bffAiCanaryPercent=0`（此阶段 `coreDisableLegacyModelResolve="0"`，Core 仍保留 `CORE_AI_KEY` + `CORE_AI_GATEWAY_KEY` 双键以确保滚动替换期间旧 Pod 平稳排空）。
   - 开启 `--set config.coreDisableLegacyModelResolve=1` 滚动重启 `core-engine`：此时 Core 与 AI Deployment **均仅引用 `CORE_AI_GATEWAY_KEY`**（不再引用 `CORE_AI_KEY`），Core 启动强校验要求 `CORE_AI_GATEWAY_KEY` 必配；验证旧客户端调用 `ResolveModel` 返回 `PermissionDenied`（零解密）、普通 CRUD / 审批 / Excel 导出均正常后，即可安全从 Secret 中移除已退出的旧 `CORE_AI_KEY`。
   - 三种部署模式的服务密钥矩阵：**Python 兼容模式**（Core/AI 仅需 `CORE_AI_KEY`）、**双轨灰度/过渡模式**（Core 需双键，主 AI 用 `CORE_AI_KEY`、灰度 AI 仅用 `CORE_AI_GATEWAY_KEY`）、**Go 全量撤销模式**（`useAiGatewayKey=true` + `canary=false` + `coreDisableLegacyModelResolve=1`，Core/AI 均仅需 `CORE_AI_GATEWAY_KEY`）。

### 8.2 异常回退与红线

- **兼容窗口内回退（尚未开启 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`）**：停止扩量，将 `config.aiModelGateway` 切回 `"python"`、`secrets.useAiGatewayKey=false` 并滚动重启 `ai-orchestrator`（Go 与 Python 均支持优雅停单排空，单轮固定走单一路径、绝不双发）。
- **全量撤销后的回退红线**：一旦开启 `CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`，**禁止为恢复服务重新开放 `ResolveModel` 明文密钥下发**；应回退至上一个已验证的 Go `core-engine` 版本，必要时暂停 AI 副本（普通 CRUD 与人工审批全程不受影响）。
- **建议观测告警阈值**：`core_model_gateway` 非取消错误率 > 1%（5m）、`MODEL_ERROR_CODE_CIRCUIT_OPEN` 持续 > 1m、`MODEL_ERROR_CODE_QUEUE_SATURATED` / `RATE_LIMITED` 突增、以及伴随普通 CRUD P95 相对无 AI 基线持续恶化 > 10%（高并发下建议独立数据库/BFF 容量）。

### 8.3 多副本配额协调与独立网关拆分决策（M7-12）

完整压测与故障恢复演练见 [M7-12 独立网关、多副本配额与故障隔离决策书](../../examples/demos/m7-baseline/m7-12-deployment-decision.md)（复验命令 `node scripts/m7-12-eval.mjs`）：

- **默认保持内嵌 Core**：实测 24c/60c AI 并发冲击下，内嵌 Core 与独立网关的普通 CRUD P95 仅差 `3.2–4.3 ms`（共享瓶颈主要在 BFF 事件循环与 PostgreSQL 会话/行锁而非 Go Core 协程），因此标准与中低并发部署**无需提前拆分独立网关**。
- **多副本必开 Redis 集中配额**：当部署 `>= 2` 个 Core 或网关副本时，必须设置 `CORE_MODEL_QUOTA_MODE=redis`（基于单次 RTT 原子 Lua 60 秒滑动窗，2 副本实测 0 超发；未开启时会出现 2× 配额击穿）。默认 `CORE_MODEL_QUOTA_REDIS_FAIL_MODE=local_fallback` 在 Redis 短暂宕机时自动降级为本机滑动窗并记 `core_model_quota_fallback` 告警，Redis 恢复后 0 重启自动切回集中限流；严格合规租户可设为 `fail_closed`。熔断器继续按副本本地维护以隔离单可用区抖动。
- **触发独立网关拆分的条件**：仅当持续 AI 并发 > 80–100c、AI 网关迭代/重启频率显著高于 Core 主业务、或合规要求最小 RPC 暴露面时，启用 `core-engine model-gateway` 独立部署（仅暴露 `ModelGatewayService` 与健康探针，独立 `MaxConns=8` DB 池，零 CRUD/Admin/ModelService RPC），并将 Python `AI_MODEL_GATEWAY_GRPC_ADDR` 指向独立网关 Service。独立网关崩溃重启后主业务 CRUD 0 错误，AI 在 `< 500 ms` 内通过快速重连退避（`100ms–1000ms`）自动恢复。
