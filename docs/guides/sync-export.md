# M3-4 同步 XLSX 导出与复验

同步导出覆盖 **BFF → Go Core → Python Worker** 完整链路：管理员先通过提案将 `builtin_export`（`format: "xlsx"`）动作固化到资源版本中，有导出权限的用户在标准列表页点击按钮后，按当前筛选、排序与动作声明的允许列顺序同步下载中文表头工作簿。

## 请求与授权边界（ADR-008 / ADR-010）

1. **动作固化与可见性**：
   - [Go Core 提案计划器](../../services/core-engine/internal/proposal/planner.go)与 [Python 草稿校验](../../services/ai-orchestrator/app/agents/drafts.py)允许挂载、启停和回退工具栏 `builtin_export`（`xlsx`）动作，权限码固定为 `app:<resource>:export`，同步上限 `1..5000` 行。
   - [Registry 投影](../../services/core-engine/internal/registry/project.go)与 [Web 引擎](../../apps/web/src/engine/index.ts)仅对同时具备 `app:<resource>:read`、`app:<resource>:export` 且对动作声明的全部导出列具备 `field:<key>:read` 权限的用户展示该按钮。
2. **绑定筛选摘要的导出委托**：
   - 浏览器向 BFF 发送 CSRF 保护的 `POST /api/resources/:resource/actions/:actionId/export`，携带 `expectedRevision`、当前 `filters`、`sortField` 与 `sortDir`（见 [exports.ts](../../apps/bff/src/exports.ts)）。
   - BFF 计算规范筛选与排序摘要 `sha256(sortField + "\n" + sortDir + "\n" + filtersRaw)`，调用 `AuthService.IssueDelegation(scope="export", resource, actionId, expectedRevision, filterHash)` 获取最长 60 秒的专用导出委托。
   - 该委托仅允许调用 `ExportService.StreamExport` 且必须精确匹配资源、动作 ID、版本与筛选摘要，不能读取会话、目录、模型或执行提案/CRUD。
3. **只读流式拉取与禁截断**：
   - [Go Core `ExportService`](../../services/core-engine/internal/exportsvc/server.go)在 `forma_core` 复核版本、动作启用状态与逐列导出权限后，在 `forma_readonly` 连接池开启 `REPEATABLE READ` 只读事务，先做 `LIMIT maxRows+1` 有界计数。
   - 行数超过上限（默认 5000 行）时立即返回 `FAILED_PRECONDITION`，Python 与 BFF 映射为 `422 EXPORT_LIMIT_EXCEEDED`，提示缩小筛选范围，禁止静默截断。
   - 0 行时仍输出带中文表头的有效工作簿；1–5000 行按 250 行分批流式传给 Python。
4. **字面量单元格与临时文件清理**：
   - [Python 导出 Worker](../../services/ai-orchestrator/app/data_worker/xlsx.py)使用 `openpyxl.Workbook(write_only=True)` 写入临时文件，所有文本、表头、枚举中文标签、精确小数与公式样式文本（如 `=SUM(A1:A2)`、`+1+1`、`-2+3`、`@cmd`、`\t=1`）均强制写入 `data_type="s"`（`inlineStr`），工作表 XML 不含 `<f>` 公式节点。
   - 生成异常、超限、拒绝或流式传输中断/取消时，均在 `finally` 中删除临时文件并取消上游 gRPC 流。

## 复验

在仓库根目录执行 `pnpm run test:export`，在独立 Docker Compose 环境中同时启动 `postgres`、`redis`、`core-engine`、`ai-orchestrator` 与 `bff`，运行 Go 全包集成测试（含 [exportsvc/integration_test.go](../../services/core-engine/internal/exportsvc/integration_test.go)）与端到端脚本 [export_smoke.py](../../services/ai-orchestrator/tests/export_smoke.py)：

- 审批挂载 `export_excel` 与 `export_orders` 后，验证按筛选导出（排除软删除行、中文表头顺序匹配、公式样式文本保持为字面量字符串、中文枚举标签正确）；
- 验证 0 行空集（仅表头）、5000 行完整同步导出与 5001 行返回 `422 EXPORT_LIMIT_EXCEEDED`；
- 验证无导出权限账号与缺敏感字段权限账号不可见按钮、直接请求返回 403 且审计落库、过期版本返回 409；
- 验证导出完成后 `ai-orchestrator` 容器临时目录残留文件数为 0（单测另验证中途取消与中断清理）。
