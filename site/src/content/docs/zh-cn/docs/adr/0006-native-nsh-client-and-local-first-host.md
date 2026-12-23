---
title: "ADR-0006: 原生 nsh 客户端与本地优先宿主"
description: "保留 apps/web 的同时构建 Rust + TSX 原生桌面端 apps/nsh，支持本机开局与后续主机迁移。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[09. 客户端、实时同步与本地优先](/zh-cn/docs/architecture/09-clients-realtime-and-local-first/)

## 背景

桌面日常使用需要更快的启动速度、系统托盘集成、流畅动效、静默后台更新以及「先在本机开箱即用、日后再迁到常驻服务器」的体验。

## 决策

构建 `apps/nsh`（Rust 宿主 `apps/nsh/native` + 响应式 TSX），与 `apps/web` / `apps/tauri` 共享同一套 `apps/server` API；本机宿主由 `apps/nsh/src/api/this-computer.ts` 管理，自动更新收口在 `apps/nsh/src/lib/app-update.ts`。

## 影响与护栏

- 业务逻辑与状态真源严格留在 `apps/server` 和 `packages/shared`，不在客户端分叉。
- UI 层严禁直接导入 `nsh/updater`。
- CI 任务 `native-client` 在 Linux 无头环境执行 `nsh check` 与全部 `apps/nsh/*.test.tsx`；`scripts/gates/nsh-surface-gate.test.mjs` 保护表面一致性。
