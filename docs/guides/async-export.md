# 异步导出指南与复验（M4-6）

本文档说明 Forma 在 M4-6 实现的异步 XLSX 导出架构、系统表演进、受控模板白名单、容错恢复、权限撤销复核与文件过期清理机制。

## 1. 同步与异步切换规则

核心判定位于 [services/core-engine/internal/asyncjobs/service.go](../../services/core-engine/internal/asyncjobs/service.go) 中的 `ShouldUseAsync(rowCount, asyncThresholdRows, templateID)`：

- **默认同步导出（M3-4）**：当请求模板为默认 `standard_table` 且估算行数 `<= asyncThresholdRows`（默认 `5000`）时，走同步流式导出。
- **自动切换异步任务（M4-6）**：满足以下任一条件时切换至 `forma_sys.sys_async_jobs` + `forma_sys.sys_outbox` 异步链路：
  1. 导出数据量超过资源动作配置的 `asyncThresholdRows`（`rowCount > asyncThresholdRows`）；
  2. 请求使用复杂格式模板（`executive_summary` 或 `audit_report`）。

## 2. 系统表与 Transactional Outbox

迁移文件 [services/core-engine/migrations/0009_async_export.sql](../../services/core-engine/migrations/0009_async_export.sql) 对导出作业表与发件箱表进行演进：

- **`forma_sys.sys_async_jobs`**：新增 `revision`、`idempotency_key`、`template_id`、`attempt`、`max_attempts`、`worker_id`、`lease_expires_at`、`artifact_sha256`、`artifact_expires_at`、`row_count`，并建立：
  - 复合唯一约束 `(workspace_id, id)`；
  - 幂等部分唯一索引 `(workspace_id, requested_by, job_type, idempotency_key)`；
  - 状态扫描索引 `(workspace_id, status, updated_at)` 与过期文件清理部分索引 `(workspace_id, artifact_expires_at)`。
- **`forma_sys.sys_outbox`**：记录 `(workspace_id, id, event_type, job_id, attempt, available_at, sent_at, created_at)`，以 `(workspace_id, job_id, attempt)` 唯一关联同工作区任务。创建任务与写入发件箱在同一 PostgreSQL 事务中原子提交，避免“库写成功但队列丢消息”或“消息先到但任务不可见”。
- `forma_readonly` 与 `PUBLIC` 对两张系统表均无任何权限，所有读写与状态流转由 `forma_core`（Go Core）受控执行。

## 3. 容错、防重入与权限复核

1. **入队幂等**：`EnqueueExport` 在 `LockGrants` 事务内实时校验 `app:<resource>:export` 与每列读取/字段策略权限（含 M4-2 `sys_field_policies`），按 `(workspace_id, requested_by, job_type, idempotency_key)` 去重，不重复生成 Outbox 事件。
2. **队列重复投递防护**：`ClaimLease` 使用 `FOR UPDATE` 行锁校验状态与租约：
   - 已被其他活跃 Worker 持有未过期租约时返回 `ErrAlreadyLeased`；
   - 已处于 `succeeded` / `failed` / `cancelled` 终态时返回 `ErrAlreadyTerminal`。
3. **Worker 进程中断与租约超时恢复**：
   - 若 Worker 中途崩溃导致租约超过 `lease_expires_at`，新 Worker 可在 `attempt < max_attempts` 时重新接管并递增 `attempt`；
   - 旧 Worker 恢复后尝试提交结果会被 `(worker_id, attempt)` 栅栏拦截（返回 `ErrLeaseLost`）；
   - Python Worker 在流式写入或保存阶段发生任何异常/中断时立即关闭工作簿并清理临时文件与暂存文件，确保 0 残留。
4. **重试上限**：超过 `max_attempts` 后（无论是显式失败还是崩溃超时重领），任务永久转入 `failed` 并记录错误原因，不再继续重试。
5. **权限撤销双重防线**：
   - **排队中撤销**：Worker 领取任务前再次实时复核提交人账户状态、角色权限与 M4-2 字段策略；若已被撤权，任务直接置为 `failed` 并落 `async_export.revoked` 审计；
   - **完成后下载前撤销**：`AuthorizeDownload` 校验任务归属（仅请求人本人可下载）、实时导出与列权限、任务终态与 `artifact_expires_at`，撤权或过期均拒绝下载。
6. **私有制品存储与过期清理**：
   - `ArtifactStore`（[services/ai-orchestrator/app/data_worker/async_export.py](../../services/ai-orchestrator/app/data_worker/async_export.py)）通过 `staging + os.replace` 原子落盘并计算 SHA-256 校验和，严格限制相对对象键（禁止 `..` 与越界路径）；
   - 到期后由 Go `CleanupExpiredArtifacts`（及 Python `ArtifactStore.sweep_expired`）物理删除本地过期 `.xlsx` 文件，将 `artifact_path` 置为 `NULL` 并落 `async_export.cleanup` 审计，同时保留任务与审计记录供追溯。

## 4. 复杂格式模板白名单（零公式保障）

[services/ai-orchestrator/app/data_worker/templates.py](../../services/ai-orchestrator/app/data_worker/templates.py) 仅允许以下内置模板，拒绝任何未登记模板或外部宏/脚本模板：

| 模板 ID | 结构说明 | 安全与边界 |
| --- | --- | --- |
| `standard_table` | 单工作表 + 样式化中文表头 + 明细行 | 全文本强制 `data_type='s'` |
| `executive_summary` | 双工作表：`导出概览`（资源、版本、筛选摘要、导出总行数及首枚举列分布统计）+ 数据明细表 | 汇总计数在流式阶段以有界内存计算后写入纯整数，零 Excel 公式（0 `<f>` 节点） |
| `audit_report` | 单工作表 `审计报表`：顶部审计元信息横幅 + 明细表 + 底部总行数汇总 | 筛选摘要与单元格均经 `_literal_cell` 强制内联字符串，中和 `=SUM(...)`/`+`/`-`/`@`/`\t` |

## 5. 复验命令

```powershell
# 1. Go 静态检查与异步导出单测
Set-Location services/core-engine
go vet -mod=readonly ./...
go test -mod=readonly -count=1 ./internal/asyncjobs

# 2. Go 全包实库集成验收（隔离 PG 16 + Redis 7.4，验证 0009 迁移与完整生命周期）
pnpm run test:policies

# 3. Python 模板白名单、零公式、进程中断与制品校验单测
Set-Location services/ai-orchestrator
.venv/Scripts/ruff.exe check app tests
.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider tests/test_async_export.py tests/test_exports.py
```
