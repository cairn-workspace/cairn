---
title: "ADR-0005: 以 @cairn/shared 作为单一真源"
description: "跨包枚举语义、协议头、正则、常量与站点配置统一收口到 packages/shared，杜绝复制粘贴漂移。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[06. 模型、账号、限额与路由调度](/zh-cn/docs/architecture/06-models-accounts-and-routing/)、[07. 存储模型、记忆、AutoDream 与技能](/zh-cn/docs/architecture/07-storage-memory-and-skills/)

## 背景

在多端与多服务并行演进过程中，重复散落的阶段数组、自定义 Header、超时魔数、正则与仓库 URL 多次发生漂移，直接引发工作区误回收和记忆冲突判定不一致等问题。

## 决策

所有跨包契约、枚举语义 helper（`packages/shared/src/phase.ts`）、协议头与标记（`packages/shared/src/protocol/`）、通用正则与公开站点配置（`packages/shared/src/data/site-config.json`）统一收口在 `packages/shared`。

## 影响与护栏

- `packages/shared` 严禁反向引用 `apps/*` 或 `packages/oar-runtime`（`scripts/gates/import-cycle-gate.mjs`）。
- 由 `scripts/gates/magic-constants-gate.mjs` 和 `scripts/gates/site-config-gate.test.mjs` 静态守护。
