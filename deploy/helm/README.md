# Forma Kubernetes Helm Chart

本目录包含 Forma 生产级 Kubernetes Helm Chart（`deploy/helm/forma`），覆盖 `migrate`（pre-install/pre-upgrade Hook）、`core-engine`、`bff`、`ai-orchestrator`、`web`、Ingress（关闭 SSE 缓冲）、PodDisruptionBudget、最小权限 NetworkPolicy 与 PrometheusRule 告警规则。

## 安全凭据边界

所有密钥必须通过预先创建的 Kubernetes Secret（`secrets.existingSecret`，推荐由 Vault / External Secrets / SealedSecrets 注入）提供，禁止写入 `values.yaml`：

- `migrate` 仅接收 `CORE_MIGRATION_DATABASE_URL`；
- `core-engine` 接收 `JWT_ED25519_SEED`、`CORE_BFF_KEY`、`CORE_AI_KEY`、`CORE_MODEL_KEY`、`CORE_DATABASE_URL`、`CORE_READONLY_DATABASE_URL`、`CORE_PREVIEW_DATABASE_URL`、`REDIS_URL`，不持有 `CORE_MIGRATION_DATABASE_URL`；
- `bff` 仅接收 `CORE_BFF_KEY`，零数据库凭据；
- `ai-orchestrator` 仅接收 `CORE_AI_KEY` 与 `REDIS_URL`，零数据库凭据，并挂载有界 `emptyDir`（`/tmp/forma-exports`）；
- `web` 零密钥。

## 常用命令

```bash
# 1. 静态检查与模板渲染校验（本机已安装 helm）
helm lint deploy/helm/forma
helm template forma deploy/helm/forma --namespace forma-prod --strict

# 2. 使用工作区内置脚本校验 Helm 模板渲染、K8s 资源与凭据隔离边界
node scripts/check-helm.mjs

# 3. 生产安装 / 升级（先创建 forma-runtime-secrets）
helm upgrade --install forma deploy/helm/forma \
  --namespace forma-prod --create-namespace \
  -f values-prod.yaml --atomic --timeout 5m
```

详细发布流程、备份恢复、密钥轮换与降级 SOP 见 [docs/guides/production-deployment.md](../../docs/guides/production-deployment.md)。
