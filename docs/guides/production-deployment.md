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
