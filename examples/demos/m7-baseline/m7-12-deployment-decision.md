# M7-12 · 独立网关、多副本配额协调与故障隔离评估及部署决策书

生成时间：2026-12-26T08:05:16.816Z ｜ 环境：隔离 Docker Postgres/Preview/Redis + 原生 Go Core / 独立 `core-engine model-gateway` + Python（`AI_MODEL_GATEWAY=go`，仅持 `CORE_AI_GATEWAY_KEY`）+ Node BFF + 确定性模型桩（**未调用真实付费模型 `eval:*`**）。

## 1. 最终部署决策（按证据触发，不盲目拆分）

| 部署阶段 / 场景 | 推荐形态 | 配额协调模式 | 决策依据 |
| --- | --- | --- | --- |
| **默认标准部署（单副本 Core / 中低并发 ≤ 60c）** | **保持内嵌 Go Core（暂不强制拆分）** | `CORE_MODEL_QUOTA_MODE=local` | 实测内嵌 Core 在 24c/60c AI 并发冲击下，普通 CRUD P95 与独立网关差距微小且无明显 DB/CPU 争用，省去独立服务运维、额外连接池与额外 gRPC 跳数 |
| **多副本 Core 或多副本网关（`replicas >= 2`）** | 内嵌或独立均可，**必须启用 Redis 集中配额** | **`CORE_MODEL_QUOTA_MODE=redis`**（默认 `local_fallback`） | 2 副本实测证明未协调 `local` 会导致 **2× 配额击穿**（上限 16 却放行 28/28）；开启 `redis` 后跨副本原子 Lua 滑动窗精确限制 **16 放行 / 12 限流（0 超发）** |
| **高并发 / 故障强隔离 / 独立扩缩容触发态** | **启用独立 `core-engine model-gateway`**（Python 设置 `AI_MODEL_GATEWAY_GRPC_ADDR`） | `CORE_MODEL_QUOTA_MODE=redis` | 触发条件任一满足时拆分：① 持续 AI 并发 > 80–100c 或模型上游高频长阻塞；② AI 网关发布/重启频率显著高于 Core 主业务；③ 合规要求最小暴露面（独立进程仅暴露 `ModelGatewayService`，无 CRUD/Admin/ModelService RPC） |

## 2. 实验一：内嵌 Core vs 独立网关资源争用与容量上限实测

- **空载普通 CRUD 基线（80 次并发查询）**：P50 `13.36 ms`，P95 `17.64 ms`，P99 `36.08 ms`，错误率 `0/80`。
- **进程内存快照**：Core 主进程 `41.6 MiB`，独立 `model-gateway` 进程额外 `32.6 MiB`（独立连接池 `MaxConns=8`，无 Preview/ReadOnly 池与后台会话清理协程）。

| 部署拓扑 | AI 并发 | CRUD P50 / P95 / P99（错误） | AI 吞吐 | AI P50 / P95 | AI 限流（429） |
| --- | ---: | ---: | ---: | ---: | ---: |
| `embedded_core` | 24c | 17.6 / 36.42 / 40.95 ms（0） | 71.12 rps | 306.64 / 395.46 ms | 0 |
| `standalone_gateway` | 24c | 18.71 / 33.2 / 37.5 ms（0） | 72.67 rps | 298.78 / 369.96 ms | 0 |
| `embedded_core` | 60c | 35.63 / 61.11 / 69.27 ms（0） | 117.01 rps | 443.41 / 673.64 ms | 0 |
| `standalone_gateway` | 60c | 34.41 / 56.84 / 60.45 ms（0） | 115.67 rps | 449.63 / 685.88 ms | 0 |

### 容量上限结论（单副本默认预算）
- **推荐稳态目标档**：单副本 `50c`（30 分钟 Soak 实测 P95 `515.5–516.7 ms`、吞吐 `97.9 rps`、合并 CPU `0.38 核`、Go RSS `~23.5 MiB`）。
- **单副本压测上限**：`100c`（P95 `524.9 ms`、吞吐 `191.2 rps`、合并 CPU `0.67 核`），受 `CORE_MODEL_MAX_INFLIGHT_GLOBAL=128` 与 `CORE_MODEL_MAX_INFLIGHT_USER=16` 有界保护，超限快速返回 `QUEUE_SATURATED` / `429` 而不拖垮 CRUD。
- **单用户公平上限**：本次 24c 并发（嵌入 CRUD P95 `36.42 ms` vs 独立 `33.2 ms`）与 60c 冲击（嵌入 CRUD P95 `61.11 ms` / 限流 `0` 次 vs 独立 `56.84 ms` / 限流 `0` 次）均验证 Core CRUD 未被模型流量拖垮。

## 3. 实验二：2 副本配额协调对照（`local` vs `redis`）

| 模式 | 副本数 | 配置 RPM 上限 | 发送请求 | 放行次数 | 限流次数（429） | 超发量 |
| --- | :---: | ---: | ---: | ---: | ---: | ---: |
| `CORE_MODEL_QUOTA_MODE=local` | 2 | 16 | 28 | **28** | 0 | **+12（击穿）** |
| `CORE_MODEL_QUOTA_MODE=redis` | 2 | 16 | 28 | **16** | **12** | **0（精确）** |

> **架构说明**：多副本间通过单次 RTT 原子 Lua 脚本（`redisReserveSlidingWindowScript`）协调全局 60 秒滑动窗 RPM/TPM；而**熔断器保持按副本本地维护**，避免单可用区网络抖动通过共享状态误熔断全集群健康副本，且省去高频错误写 Redis 开销。

## 4. 实验三：故障隔离与恢复演练记录

1. **演练 A · 独立网关进程强制崩溃（`SIGKILL`）**：网关宕机期间，Core 主业务 CRUD **40/40 全部成功**（P95 `17.21 ms`，`0` 失败），AI 请求干净失败不阻塞主业务；重启 `core-engine model-gateway` 后 **468.7 ms** 内自动恢复 100% 可用。
2. **演练 B · Redis 故障降级与自动恢复**：停止真实 Docker Redis 容器后，`CORE_MODEL_QUOTA_REDIS_FAIL_MODE=local_fallback` 自动降级至本机滑动窗（记录 `1` 次 `core_model_quota_fallback` 告警），AI 与 CRUD（`20/20`）均保持可用；重启 Redis（耗时 `514.6 ms`）后 **无需重启任何网关进程** 即自动恢复集中配额计数（剩余 3 槽位放行 `3` 次、后续 `2` 次精准限流 `429`）。严格合规租户可切为 `fail_closed`（已在 Go 单测验证）。
3. **演练 C · 优雅停机排空**：Go `Governor.Shutdown` 与 `gRPC.GracefulStop` 在 POSIX `SIGTERM` 下停接新单并等待在途完成（已由 `governor_test.go` 覆盖；本次 Windows 环境下 `proc.kill('SIGTERM')` 由 OS 直接终止进程，`inflightCompletedCleanly=false`，生产 Linux/K8s 容器均支持完整 POSIX `SIGTERM` 排空）。
4. **安全与零泄露**：全程 `ResolveModel` 调用 `0` 次，所有进程日志 API Key 泄漏 `0` 次。
