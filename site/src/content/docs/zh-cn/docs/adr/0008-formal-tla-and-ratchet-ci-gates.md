---
title: "ADR-0008: TLA+ 形式化模型与棘轮 CI 门禁"
description: "用可执行的棘轮检查、红灯对照测试与 TLA+ 形式化模型保护并发协议、代码卫生与架构文档新鲜度。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[10. 安全边界、形式化验证与运维](/zh-cn/docs/architecture/10-security-verification-and-operations/)

## 背景

在多 Agent 并行高频迭代的仓库里，纯文字规范很快失效：热点文件膨胀、重复常量回流、文档路径过期、并发状态机出现难以复现的竞态。

## 决策

将关键结构、安全、生命周期与文档不变量下沉为 CI 棘轮门禁（`scripts/gates/`）和 TLA+ 形式化模型（`docs/tla/`），所有回归测试要求在旧代码上红灯（`scripts/testing/red-on-parent.mjs`）。

## 影响与护栏

- `.github/workflows/ci.yml` 对每个 PR 与合并队列条目执行完整棘轮检查与 `ops-tests`。
- `scripts/gates/docs-path-gate.mjs` 自动守卫文档路径存在性、废弃 URL 清零、中英对齐、站点同步与 Mermaid 渲染有效性。
- `scripts/ops/quality/run-s175-gates.mjs` 守卫特性清单、仿真与变异覆盖率。
