---
title: "13. 故障模式与恢复矩阵（FMEA）"
description: "列出 Cairn 14 类关键故障模式的爆炸半径、检测信号、自动恢复策略、运维手册以及 TLA+ / CI 防护门禁。"
---

本篇按工程 FMEA（Failure Modes and Effects Analysis）方法，系统梳理 Cairn 的 14 类真实故障模式、自动遏制手段与排障入口。

## 故障遏制闭环

```mermaid
flowchart LR
  D["发现故障"] --> C["结构化分类"]
  C --> F["围栏隔离"]
  F --> R{"可恢复?"}
  R -->|"是"| A["重试 / 挂起"]
  R -->|"否"| E["升级给主人"]
```

## FMEA 矩阵（14 类关键故障）

| 故障模式 | 涉及组件 | 爆炸半径 | 检测信号 | 自动恢复 | 运维动作 / 手册 | 门禁 / TLA+ 证明 |
|---|---|---|---|---|---|---|
| Runner 中途掉线 | `apps/daemon`, `apps/server` | 单个运行中任务 | 心跳超时；WS 断开 | 标记 `parked_offline`；经 `apps/server/src/services/tasks/stranded-todo-repair.ts` 修复滞留任务 | 恢复 Runner 上线或改派任务 | `docs/tla/step-claim/StepClaim.tla` (`P1`, `P2`) |
| 模型商 `429` / `529` / 额度耗尽 | 模型路由 | 共用该账号的任务 | `classifyStepFailure` 返回 `quota` / `capacity`（`packages/shared/src/task-failure.ts`） | 静默挂起为 `rate_limited`（`apps/server/src/services/tasks/retry-parking.ts`）；到期自动续跑（`apps/server/src/services/coordinator/coordinator-quota-resume.ts`） | 切换账号或等待重置窗口 | `RETRY_STREAK_LIMIT = 3`（`packages/shared/src/task-failure.ts`） |
| 评审后分支有新提交 | 合并门禁 | 单张待审批合并卡 | `head-moved` 冲突码（`TASK_SHIP_CONFLICT_REASONS`） | 旧卡片自动失效（`apps/server/src/services/tasks/merge-confirm.ts`），强制基于最新 SHA 重新评审 | 重新审阅新 Diff 后再确认合并 | `docs/tla/merge-gate/MergeGate.tla` (`P1`, `P2`, `P4`) |
| 合并冲突或工作区脏状态 | `apps/daemon` Git | 单个任务分支 | `worktree-dirty` 或 `taskMergeConflictSchema` 冲突列表 | 在隔离工作区执行试合并（`apps/daemon/src/workspace-test-merge.ts`），上报冲突文件且不污染主分支 | 在任务分支解冲突或丢弃改动 | `apps/server/src/services/tasks/task-ship.ts` |
| 重复领单或停机/归档后的僵尸 Worker | 调度器 | 单步 / Runner 槽位 | 过期 `runEpoch`（`stale_run_epoch`） | 丢弃旧 epoch 的晚到结果（`apps/server/src/services/oar/superseded-session.ts`） | 若僵尸持续存在，重启对应 Runner | `docs/tla/step-claim/StepClaim.tla` (`P3`–`P7`) |
| Runner 磁盘或内存不足 | `apps/daemon` | 该机器的新派单 | `runner_disk_low` / `runner_memory_low`（`apps/daemon/src/workspace-disk.ts`、`apps/daemon/src/memory-probe.ts`） | 准入门禁（`apps/server/src/services/tasks/dispatch-eligibility.ts`）拦截往该机器派新活 | 清理磁盘或回收已结束 Worktree | `scripts/ops/verify/agent-passage.mjs` (`host-disk-free`) |
| OAR 子进程崩溃或孤儿进程树 | `apps/daemon`, `packages/oar-runtime` | 单个 Harness 会话 | 子进程异常退出或停止超时 | 强制整树回收（`apps/daemon/src/process-tree.ts`、`apps/server/src/services/oar/oar-stop-timeout.ts`），标记 `interrupted` 并干净回滚 | 查看错误详情后重试任务 | `docs/tla/runtime/OarFollowupLifecycle.tla` |
| SSE 断线或 `globalSeq` 缺口 | 实时流 | 当前浏览器 / `nsh` 视图 | `gap` 事件（`afterSeq`/`expectedSeq`）或 `cursor_expired` | 从最近检查点重放持久化流（`apps/server/src/services/oar/oar-stream-store.ts`） | 自动重连；若标签页休眠过久则刷新页面 | `STREAM_RESTART_CLOSE_CODE = 1012` |
| 超大 MCP 工具输出挤爆上下文 | `packages/oar-runtime` | 单轮 Agent 上下文 | 返回体超过 `8 KB`（`DEFAULT_MAX_RESULT_BYTES`） | 替换为预览 + `resultId`（`__cairnTruncated`），由 Agent 通过 `query_result` 按需 JMESPath 钻取（`packages/oar-runtime/src/mcp-result-gate.ts`） | 无需人工干预 | `packages/oar-runtime/src/mcp-result-gate.ts` |
| Git 推送被拒或越权推送 workflow | `apps/daemon` 凭证 | 单次仓库推送 | `push_refused` 或 `WORKFLOW_PUSH_REFUSAL` | 显式失败并给出可操作提示，绝不回退到主人全局密钥（`apps/daemon/src/oar-git-credential.ts`） | 授予对应权限或单独推送 `.github/workflows` | `docs/tla/runtime/StepGitKeyScope.tla` |
| SQLite WAL 膨胀或主机迁移中断 | `apps/server` | 全局控制面 | 磁盘占用飙升或迁移状态未收口 | 一致性备份脚本（`scripts/ops/deploy/backup-server-db.sh`）与原子切换（`apps/server/src/services/system/host-migration.ts`） | 按 `docs/ops/database-backup.md` 恢复验证过的备份 | `apps/server/src/db/client.ts` |
| 浏览器 / CUA / PTY 资源泄漏 | `apps/daemon` 设备 | 本机设备槽位 | 停止或崩溃后状态残留 | 会话结束即触发有界回收流程 | 若 OS 句柄仍占用，重启 Runner Daemon | `docs/tla/runtime/BrowserActivityLifecycle.tla`, `DesktopCuaLifecycle.tla`, `ManualShellPtyLifecycle.tla` |
| Coordinator 等待登录或 IM 通道异常 | `apps/server` IM/Auth | 远程通知 / 登录流程 | 登录中继过期或发送失败 | 任务保持等待态并在 Web / 桌面端展示可重试状态（`apps/server/src/services/im/`） | 重新授权通道或在界面完成登录 | `docs/tla/runtime/CoordinatorSignInWait.tla` |
| ACP 公共注册表 CDN 故障 | `apps/server` ACP | 注册表目录浏览 | HTTP 超时（`8_000 ms`）或非 2xx | 回退到磁盘缓存（`15 min` TTL、`60 s` 退避）或内置 `ACP_PUBLIC_REGISTRY_PRESETS`（`apps/server/src/services/oar/acp-registry.ts`） | 无需人工干预，已安装 Harness 不受影响 | `apps/server/src/services/oar/acp-registry.ts` |

## 故障排查标准动作

1. **先看线上真实健康**：执行 `node scripts/ops/verify/agent-passage.mjs health --target prod`（详见 `docs/ops/production-checks.md`），核对部署 SHA、Runner 版本、磁盘余量与核心工具数。
2. **区分控制面与 Runner**：判断是全项目共性故障（控制面 / SQLite / 上游模型商），还是单台机器故障（`machine_presence`、`runner_disk_low`、`runner_memory_low`）。
3. **严禁绕过围栏不变量**：不要强行跳过 `head-moved` 合并，不要在任务仍持有活跃 `runEpoch` 时删其 Worktree，不要跳过备份流程直接手改线上 SQLite（`docs/ops/database-backup.md`）。
4. **恢复后固化护栏**：确认滞留任务已退出 `parked_offline` / `rate_limited`，校验 `docs/tla/` 负对照无回退，并把根因沉淀为自动化测试或 CI 门禁。

## 相关文档

- [03. 合并队列与交付闭环](/zh-cn/docs/architecture/03-merge-queue-and-delivery/)
- [10. 安全边界、形式化验证与运维](/zh-cn/docs/architecture/10-security-verification-and-operations/)
- [12. 协议契约、线协议 Schema 与性能预算](/zh-cn/docs/architecture/12-protocol-contracts-and-schemas/)
- [ADR-0008: TLA+ 形式化模型与棘轮 CI 门禁](/zh-cn/docs/adr/0008-formal-tla-and-ratchet-ci-gates/)
