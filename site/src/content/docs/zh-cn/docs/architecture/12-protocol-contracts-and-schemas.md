---
title: "12. 协议契约、线协议 Schema 与性能预算"
description: "梳理客户端、控制面与纯出站执行机之间的 REST 路由域、SSE 通道、x-cairn-* 请求头、错误码注册表与前端性能预算。"
---

本篇汇集客户端（`apps/web`、`apps/nsh`、`apps/tauri`）、控制面（`apps/server`）与纯出站执行机（`apps/daemon`）之间的版本化协议契约。所有运行时载荷均由 `packages/shared` 中的 Zod Schema 统一校验。

## 实时 SSE 订阅与断线恢复时序

浏览器端只维持一条长连接团队流，动态调整订阅的会话列表而无需重建连接。

```mermaid
sequenceDiagram
  participant Client as 客户端 (Web / nsh)
  participant Server as 服务端 (apps/server)
  participant Store as 流存储 (oar-stream-store)
  Client->>Server: GET /api/teams/:id/stream
  Server-->>Client: hello (connectionId, followRevision)
  Client->>Server: PUT /api/streams/:connectionId/conversations
  Server->>Store: 从 afterSeq / checkpoint 读取
  Store-->>Server: records / checkpoint
  Server-->>Client: conversation 信封 (records | text_delta | activity)
  Note over Client,Server: 每 10 秒 ping - 服务端重启返回 1012
  Client->>Server: 携带最新 globalSeq 重连
  Server-->>Client: 缺失时下发 gap (afterSeq, expectedSeq)
```

## REST API 路由域（`apps/server/src/routes/`）

| 领域 | 路由文件 | 核心职责 |
|---|---|---|
| 核心与启动快照 | `apps/server/src/routes/bootstrap.ts`, `apps/server/src/routes/core.ts`, `apps/server/src/routes/deploy.ts` | 主人身份、团队、首屏快照、健康与部署元信息 |
| Coordinator 与会话 | `apps/server/src/routes/coordinator.ts`, `apps/server/src/routes/conversations.ts`, `apps/server/src/routes/drafts.ts` | 主助手对话、快捷回复、附件与草稿 |
| 任务与运行 | `apps/server/src/routes/todos.ts`, `apps/server/src/routes/runs.ts`, `apps/server/src/routes/helpers.ts` | 任务生命周期、运行时间线、子助手委派 |
| OAR 运行时与流 | `apps/server/src/routes/oar-runtimes.ts`, `apps/server/src/routes/oar-streams.ts` | Harness 清单、登录中继、持久化流分页读取 |
| 执行机 Runner | `apps/server/src/routes/machine.ts`, `apps/server/src/routes/machine-auth.ts`, `apps/server/src/routes/machine-callbacks.ts`, `apps/server/src/routes/machine-presence.ts`, `apps/server/src/routes/runner-install.ts` | 出站注册挑战、在线心跳、领单/回调、安装脚本 |
| 项目与知识 | `apps/server/src/routes/projects.ts`, `apps/server/src/routes/memories.ts`, `apps/server/src/routes/resources.ts` | 仓库与 Git 设置、记忆/AutoDream、Skills/MCP |
| 产物与文件 | `apps/server/src/routes/artifacts.ts`, `apps/server/src/routes/artifact-notes.ts`, `apps/server/src/routes/uploads.ts`, `apps/server/src/routes/message-files.ts` | HTML 报告、批注、分片上传与附件 |
| 设备、IM 与远程 | `apps/server/src/routes/browser.ts`, `apps/server/src/routes/preview.ts`, `apps/server/src/routes/remote.ts`, `apps/server/src/routes/im.ts`, `apps/server/src/routes/push.ts`, `apps/server/src/routes/schedule-webhook.ts`, `apps/server/src/routes/local-api.ts` | 浏览器/CUA 控制、WebRTC 信令、Slack/微信、Web Push、Webhook |

## SSE 通道与关键参数（`packages/shared/src/protocol/sse.ts`）

| 通道 | 端点 | 消费方 | 作用 |
|---|---|---|---|
| `team` | `/api/teams/{id}/stream` | 浏览器 / `nsh` / Tauri | 单标签页唯一长连接：承载在线状态、任务、构建、通知、账号事件及订阅的 `conversation` 信封 |
| `conversation` | `/api/conversations/{id}/stream` | 移动端 | 单会话直连文本流 |
| `machine` | `/api/machine/stream` | `apps/daemon` | 低延迟领单唤醒与同步指令 |

关键常量：
- `TEAM_STREAM_PING_INTERVAL_MS`：`10_000` ms 心跳保活。
- `STREAM_RESTART_CLOSE_CODE`：`1012`（服务端重启时触发客户端无感重连，不弹错误条）。
- `MAX_STREAM_CONVERSATIONS`：单连接最多同时订阅 `16` 个会话。

## 纯出站执行机线协议边界

| 契约 | 真源路径 | 硬性上限 |
|---|---|---|
| Runner 控制与遥测 | `packages/shared/src/protocol/machine-wire.ts` | `MACHINE_ENROLL_CHALLENGE_SUBJECT = 'enroll'`；历史主机密钥最多 `8` 把 |
| 领单载荷 | `packages/shared/src/protocol/claim-payload.ts` | 带版本字段（`CLAIM_PAYLOAD_VERSION`），承载本地合并与目录动作指令 |
| 持久化流追加 | `packages/shared/src/records/stream.ts` | 单批 `1–500` 条记录；每 `1000` 条生成一次检查点（`DEFAULT_CHECKPOINT_EVERY_RECORDS`） |
| Git 回执 | `packages/shared/src/records/stream.ts` | `GIT_RECEIPT_MAX_FILES = 10_000`（超出部分计入 `omittedFiles`） |
| MCP 输出门禁 | `packages/oar-runtime/src/mcp-result-gate.ts` | 内联上限 `8 KB`（`DEFAULT_MAX_RESULT_BYTES`）、`64 MB` LRU 缓存、`2 KB` 预览样本、`query_result` JMESPath 钻取 |

## 自定义 HTTP 请求头与 WS 子协议

全仓自定义头统一收口于 `packages/shared/src/protocol/headers.ts`（`CAIRN_HEADERS`）：

| 分组 | 请求头 |
|---|---|
| 上传与分片 | `x-cairn-filename`, `x-cairn-caption`, `x-cairn-total-size`, `x-cairn-range-start`, `x-cairn-range-end`, `x-cairn-partial` |
| OAuth 中继 | `x-cairn-oauth-status`, `x-cairn-oauth-kind`, `x-cairn-oauth-reason`, `x-cairn-oauth-connector` |
| 流与投递 | `x-cairn-connection-id`, `x-cairn-signal-ticket`, `x-cairn-delivery`, `x-cairn-refresh` |
| 自动化与设备 | `x-cairn-automation-id`, `x-cairn-owner-channel`, `x-cairn-computer-ack`, `x-cairn-browser-auth` |

WebSocket 子协议前缀（`WS_SUBPROTOCOL_PREFIXES`，`packages/shared/src/error-codes.ts`）：
- `cairn-screen.` — 桌面/浏览器实时画面流
- `cairn-pty.` — 交互式终端 PTY 桥接

## 结构化错误码与拒单码

| 注册表 | 真源路径 | 枚举值 |
|---|---|---|
| `DISPATCH_REJECT_CODES` | `packages/shared/src/error-codes.ts` | `runner_disk_low`, `runner_memory_low`, `project_max_concurrent`, `runtime_unsupported`, `capability_mismatch`, `no-signed-in-runner`, `project-on-other-machine` |
| `CLIENT_ERROR_CODES` | `packages/shared/src/error-codes.ts` | `session_closed`, `session_not_found`, `stale_run_epoch`, `cursor_expired`, `worktree-dirty` |
| `TASK_SHIP_CONFLICT_REASONS` | `packages/shared/src/records/stream.ts` | `not-a-project-task`, `no-git-workspace`, `nothing-to-ship`, `already-shipping`, `session-running`, `head-moved` |
| `gitReceiptReasonSchema` | `packages/shared/src/records/stream.ts` | `no_changes`, `push_refused`, `repo_missing`, `commit_failed`, `receipt_failed` |
| `taskShipReasonCodeSchema` | `packages/shared/src/records/stream.ts` | `direct_push_failed`, `custom_instruction_no_update` |
| `STEP_FAILURE_KINDS` | `packages/shared/src/task-failure.ts` | `disk`, `quota`, `capacity`, `model_unavailable`, `runtime_outdated`, `network`, `other` |

## 量化性能预算与 SLO

前端性能上限锁死在 `apps/web/perf/budgets.json`，由 `scripts/gates/perf-budget-ratchet.mjs` 在 CI 中做单调棘轮守卫（任何放宽上限的改动都会红灯）。

| 指标 | 上限 | 含义 |
|---|---|---|
| `coldStartMs.median` / `coldStartMs.max` | `2000 ms` / `3000 ms` | 首屏工作台可交互时间 |
| `keystroke.idle.p95Ms` / `keystroke.streaming.p95Ms` | `32 ms` / `36 ms` | 空闲与流式输出时的输入响应延迟 |
| `stream.loafOver50` / `stream.loafMaxMs` | `8` / `250 ms` | 高频流式输出期间长动画帧上限 |
| `scroll.loafOver50` / `scroll.loafMaxMs` | `10` / `400 ms` | 长对话滚动流畅度预算 |
| `memory.heapMb` / `memory.pssMb` | `40 MB` / `450 MB` | 渲染进程 JS 堆与常驻内存上限 |
| `initialJsGzipKb` | `480 KB` | 首包 gzip 后 JS 体积预算 |
| `cls.project-switch` / `projectSwitch.greetingFlash` | `0.01` / `0` | 切换项目零明显跳动与零闪烁 |
| `flicker.opacityDip` / `flicker.blink` / `resize.blankScreen` | `0` / `0` / `0` | 零视觉闪烁与缩放白屏 |

## 相关文档

- [05. OAR 运行时与 Harness 边界](/zh-cn/docs/architecture/05-oar-runtime-and-harnesses/)
- [09. 客户端、实时同步与本地优先](/zh-cn/docs/architecture/09-clients-realtime-and-local-first/)
- [13. 故障模式与恢复矩阵（FMEA）](/zh-cn/docs/architecture/13-failure-modes-and-fmea/)
- [14. 领域事件与状态跃迁目录](/zh-cn/docs/architecture/14-domain-events-and-state-catalog/)
