---
title: "01. 系统全景与部署拓扑"
description: "Cairn 的 C4 系统上下文、容器职责划分以及桌面本地优先、自托管 Docker 与私网远程访问拓扑。"
---

Cairn 是面向单人开发者的本地优先编程 Agent Harness，运行在用户自有机器与模型订阅之上。整体架构拆分为单一控制面、只出站的执行机和薄客户端三层。

## C4 上下文图

```mermaid
flowchart LR
  Owner["主人 (桌面 / 浏览器 / 手机)"] --> Clients["客户端 (apps/web, apps/nsh, apps/tauri)"]
  Owner --> Chat["聊天渠道 (Slack / 微信)"]
  Clients --> Server["控制面 (apps/server)"]
  Chat --> Server
  Server --> Github["GitHub (API / Webhook / App Token)"]
  Server --> Providers["模型服务商与订阅"]
  Runner["执行机 (apps/daemon)"] -->|"出站 HTTPS / WSS"| Server
  Runner --> Repos["本地 Git 仓库与 Worktree"]
  Runner --> Tools["MCP / 浏览器 / 桌面 CUA"]
```

## 容器职责矩阵

| 容器 | 代码位置 | 核心职责 | 运行时 |
|---|---|---|---|
| 控制面服务端 | `apps/server` | HTTP/SSE/WS API、SQLite + Drizzle 持久化、Coordinator、合并队列、记忆、定时与 IM | Node.js 24 (`Hono`) |
| 执行机 Daemon | `apps/daemon` | 出站执行进程（`cairn-runner`）、Worktree + CoW 准备、Git 回执、Skills/MCP 同步、PTY/浏览器/桌面驱动 | Node.js 24 |
| OAR 适配层 | `packages/oar-runtime` | 隔离 `@botiverse/oar`、ACP 协议适配、受管安装、8 KB MCP 输出门禁 | TypeScript 库 |
| 共享契约 | `packages/shared` | Schema、枚举语义 helper、协议头/标记、常量与 `site-config.json` | TypeScript 库 |
| Web 前端 | `apps/web` | 浏览器 / PWA 与 Tauri 内嵌共用的 React SPA | React + TanStack Query |
| 原生客户端 | `apps/nsh` | macOS / Windows 原生桌面端，含本机宿主启停与后台自动更新 | Rust + TSX (`nsh`) |
| Tauri 壳 | `apps/tauri` | 包裹 `apps/web` 的轻量桌面容器 | Tauri |
| App Token 签发器 | `infra/app-token-mint` | 基于 Unix socket 的最小权限 GitHub App 临时令牌服务 | Node.js 守护进程 |
| 官网与文档站 | `site` | 中英双语产品手册、指南、架构专题与 ADR | Astro + Starlight + `pele` |

## 主要部署形态

1. **桌面本地优先（`apps/nsh` / `apps/tauri`）**：直接在本机拉起服务端与本地执行机；后续需要常驻主机时，通过 `apps/server/src/services/system/host-migration.ts` 与 `apps/nsh/src/api/this-computer.ts` 无缝迁移。
2. **Docker 自托管常驻服务端（`infra/compose/docker-compose.yml`）**：前置 Caddy 自动 HTTPS（`infra/compose/Caddyfile`），可选开启 Litestream WAL 持续复制（`infra/docker/litestream-config.mjs`）；笔记本、Mac mini 与 VPS 作为出站执行机接入。
3. **Tailscale 私网直连（`docs/deploy/tailscale-mobile.md`）**：通过 `tailscale serve` 或私有 Unix socket 校验 tailnet 身份，叠加 `SECURITY.md` 定义的 CSRF 校验。
4. **零局域网 WebRTC 远程访问**：通过 `apps/server/src/routes/remote.ts` 完成信令协商，端到端 DTLS DataChannel 传输 API 与流数据，无需开放入站端口。

## 核心架构边界

- **客户端不直连执行机**：`apps/web` 与 `apps/nsh` 的所有指令都经由 `apps/server` 转发与鉴权。
- **单一数据真源**：只有 `apps/server` 持有 SQLite（`apps/server/src/db/client.ts`）；执行机只操作本机文件系统并通过 `packages/shared/src/protocol/machine-wire.ts` 上报。
- **单一 OAR 边界**：仅 `packages/oar-runtime` 允许直接引用 `@botiverse/oar`，由 `scripts/gates/oar-boundary-gate.mjs` 强约束。
- **单一品牌站点配置**：`packages/shared/src/data/site-config.json` 统一驱动站点域名、仓库地址与统计配置，由 `scripts/gates/site-config-gate.test.mjs` 校验。

## 相关决策

- [ADR-0003: 单控制面 SQLite WAL 数据库](/zh-cn/docs/adr/0003-sqlite-wal-single-control-plane/)
- [ADR-0004: 纯出站执行机 WebSocket 协议](/zh-cn/docs/adr/0004-outbound-only-runner-websocket/)
- [ADR-0006: 原生 nsh 客户端与本地优先宿主](/zh-cn/docs/adr/0006-native-nsh-client-and-local-first-host/)
