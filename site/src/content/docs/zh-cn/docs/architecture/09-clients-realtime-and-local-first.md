---
title: "09. 客户端、实时同步与本地优先"
description: "Web SPA 与原生 Rust/TSX 客户端共用启动快照 + SSE 失效协议，覆盖 Tailscale/WebRTC 远程访问与主机迁移。"
---

Cairn 提供两套共享同一服务端真源的客户端：React Web SPA（`apps/web`，同时用于 `apps/tauri`）与原生 Rust + TSX 桌面端（`apps/nsh`）。两者都遵循「启动快照 + 实时失效」模式。

## 快照与实时失效时序

```mermaid
sequenceDiagram
  participant U as 客户端 (apps/web 或 apps/nsh)
  participant S as 控制面 (apps/server)
  participant E as TeamStreamHub (events.ts)

  U->>S: GET /api/bootstrap (获取初始快照)
  S-->>U: 返回项目、任务、执行机、模型与鉴权状态
  U->>S: 使用短期 ticket 建立 SSE / WS 连接
  S->>E: 订阅团队事件流
  E-->>U: 推送轻量失效通知与流式增量
  U->>S: 精准重拉受影响查询或追加记录流
```

- **状态归属（`apps/web/AGENTS.md`）**：服务端响应是真源，TanStack Query 是缓存，本地状态仅存交互草稿，URL 表达可分享导航。
- **零直连执行机**：浏览器与原生端均通过 `apps/server` 路由（`apps/server/src/routes/bootstrap.ts`、`conversations.ts`、`todos.ts`、`oar-streams.ts`、`preview.ts`、`remote.ts`）访问设备与任务。

## Web 客户端（`apps/web`）

- **设计体系**：`apps/web/DESIGN.md` 与按路径查规矩的 `scripts/gates/design-rules-for.mjs`。
- **虚拟滚动选区保持**：`apps/web/src/kept-range.ts` 按行标识维持选区，`apps/web/src/selection-highlight.ts` 负责独立绘制高亮。
- **内置 Mermaid 渲染**：`apps/web/src/detail/mermaid-block.tsx` 懒加载 `pele/lazy` 并绑定 `--pele-*` 主题变量。
- **无痛热更新重载**：`apps/web/src/stale-build-reload.ts` 在上传或编辑进行中自动暂缓重载。
- **性能棘轮**：`apps/web/perf/BUDGETS.md` 与 `scripts/gates/perf-budget-ratchet.mjs` 守住包体积与流畅度上限。

## 原生客户端（`apps/nsh`）

- **技术栈**：Rust 宿主（`apps/nsh/native`）叠加响应式 TSX 视图（`apps/nsh/App.tsx`、`apps/nsh/src/api/`、`apps/nsh/src/lib/`、`apps/nsh/src/store/`）。
- **本机模式（`apps/nsh/src/api/this-computer.ts`）**：按 `runsTasksHere` 启停本机内嵌服务端或本机执行机，退出/登出自动回收。
- **主机迁移（`apps/server/src/services/system/host-migration.ts`、`apps/nsh/src/lib/machine-handoff.ts`）**：支持从本机开局平滑迁移到常驻服务器。
- **后台自动更新（`apps/nsh/src/lib/app-update.ts`、`apps/nsh/src/store/app-store.ts`）**：后台静默下载并在退出时安装；UI 层严禁直接引用 `nsh/updater`。
- **离线缓存与深链**：`apps/nsh/src/lib/offline-cache.ts`、`live-link.ts`、`deep-link.ts` 与语音输入 `voice-input.ts`。

## 远程访问传输层

| 模式 | 入口 | 鉴权方式 |
|---|---|---|
| 本机回环 | `http://127.0.0.1:8787` | 回环同 UID 规则（`SECURITY.md`；容器 `CAIRN_REQUIRE_TOKEN=1` 时关闭） |
| Tailscale 私网 | `tailscale serve` / 私有 Unix socket | `Tailscale-User-Login` + `tailscale whois` + CSRF 校验 |
| 零局域网 WebRTC | `apps/server/src/routes/remote.ts` | HMAC 信令房间 + DTLS DataChannel 端到端加密 |
| 反向代理 HTTPS | `infra/compose/Caddyfile` | 主人密码会话、一次性配对码或 Bearer Token |

## 相关决策

- [ADR-0006: 原生 nsh 客户端与本地优先宿主](/zh-cn/docs/adr/0006-native-nsh-client-and-local-first-host/)
- [01. 系统全景与部署拓扑](/zh-cn/docs/architecture/01-system-overview/)
