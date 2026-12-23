---
title: "ADR-0002: 用单一 OAR 运行时边界隔离上游依赖"
description: "将所有 @botiverse/oar 引用、ACP 适配、受管安装与 8 KB MCP 门禁集中到 packages/oar-runtime。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[05. OAR 运行时与 Harness 边界](/zh-cn/docs/architecture/05-oar-runtime-and-harnesses/)

## 背景

Cairn 基于 `@botiverse/oar` 驱动多种编程 Harness。如果业务代码直接散落引用上游 SDK 或硬编码 CLI 路径，每次升级都会大面积波及，且工具输出截断与账号环境隔离难以保持一致。

## 决策

所有 `@botiverse/oar` 引用、Harness 发现、受管安装、ACP 适配与 8 KB MCP 输出门禁一律收敛进 `packages/oar-runtime`。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 单一 `packages/oar-runtime` 边界 | 升级影响面唯一；统一门禁与环境变量隔离；可静态检查 | 少量薄封装转换代码 | **采纳** |
| 在 server/daemon 直接引用 `@botiverse/oar` | 初期少一层 | 上游升级改动面爆炸，安全与截断行为易漂移 | 拒绝 |

## 影响与护栏

- `scripts/gates/oar-boundary-gate.mjs` 拦截越界引用并核验 `OAR_HARNESS_CATALOG` 一致性。
- `scripts/gates/oar-zero-stale-scan.mjs` 与 `scripts/ops/quality/oar-drift-audit.mjs` 保障零废弃符号与上游 API 覆盖审计。
