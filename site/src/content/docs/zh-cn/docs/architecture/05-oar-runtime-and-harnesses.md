---
title: "05. OAR 运行时与 Harness 边界"
description: "通过 packages/oar-runtime 单一适配层隔离 @botiverse/oar 与多种 Harness，并统一实施 8 KB MCP 输出门禁。"
---

Cairn 支持接入 Claude Code、Codex、pi 及任意 ACP 兼容 CLI，但不把任何厂商 SDK 类型泄漏到控制面或客户端中。`packages/oar-runtime` 是面向 `@botiverse/oar` 的唯一适配边界。

## 边界架构图

```mermaid
flowchart LR
  Server["apps/server"] --> Seam["packages/oar-runtime"]
  Daemon["apps/daemon"] --> Seam
  Seam --> Oar["@botiverse/oar"]
  Seam --> Acp["ACP 适配器 (packages/oar-runtime/src/acp)"]
  Seam --> Install["受管安装 (managed-install.ts)"]
  Seam --> McpGate["8 KB MCP 输出门禁 (mcp-result-gate.ts)"]
  Seam --> Catalog["Harness 清单 (packages/shared/src/oar-harnesses.ts)"]
```

CI 静态护栏：
- `scripts/gates/oar-boundary-gate.mjs`：禁止在适配边界外直接引用 `@botiverse/oar` 或硬编码 Harness 路径，并校验与 `OAR_HARNESS_CATALOG` 一致。
- `scripts/gates/oar-zero-stale-scan.mjs`：阻止已废弃的 OAR 符号回流代码库。
- `scripts/ops/quality/oar-drift-audit.mjs`：对照 `scripts/ops/quality/oar-coverage-manifest.json` 审计上游 `@botiverse/oar` 全部 API 覆盖度。

## `packages/oar-runtime/src/` 核心模块

| 文件 | 职责 |
|---|---|
| `adapter.ts` | 将 Cairn 回合意图翻译为 OAR 会话与标准化流事件 |
| `lifecycle.ts` | 会话启动、追问、纠偏（steer）、停止与销毁 |
| `stream-mapper.ts`、`record-pump.ts` | 将上游事件映射为统一的 `StreamRecord` |
| `harness-registry.ts`、`harness-config-locations.ts`、`harness-fallback.ts` | 跨平台 Harness 发现、配置路径解析与回退策略 |
| `managed-install.ts` | 自动安装并校验固定版本的 Harness |
| `account-env.ts`、`provider-auth.ts`、`credentials.ts` | 构造按账号隔离的环境变量与登录校验 |
| `mcp.ts`、`mcp-bridge.ts`、`stdio-mcp-proxy.ts` | 暴露控制面工具并桥接外部 stdio / HTTP MCP 服务 |
| `mcp-result-gate.ts` | 实施 8 KB 输出截断、JMESPath 查询、行/子串切片、`offset`/`nextOffset` 分块与 3 次无效查询熔断 |
| `mcp-tool-economy.ts` | 压缩工具 Schema 体积，保护模型上下文窗口 |
| `repo-instructions.ts`、`tui-handoff.ts` | 加载仓库指令文件并支持向交互式 TUI 交接 |


**原生直续与配额续跑轻提示契约（`packages/shared/src/prompts/quota-continue.ts`、`input-record.ts`、`adapter-lifecycle-open.ts`、`adapter.ts`）**：`openAndBindAdapterLifecycle` 返回 `resumeDisposition`（`direct-resumed`、`cold-fallback` 或 `fresh`）。按 `WorkerResumeAndEmptyCommit.tla` 契约，原生直续仅在 `(runtime, accountId)` 不变时发生，原生会话本身已携带完整历史；因此当 `direct-resumed` 且命中 `isQuotaContinueOrigin`（`kind: 'automation'`，且 `source` 为 `SYSTEM_INPUT.quotaSwitched.source`（`quota-switched`）或 `SYSTEM_INPUT.quotaResumed.source`（`quota-resumed`））时，adapter 统一只发送同一条英文短续跑指令 `SYSTEM_QUOTA_CONTINUE_PROMPT`，不再为换号与同号恢复维护两条不同提示，也不重发整份 Brief 重新预热 prompt cache。一旦走 `cold-fallback`/`fresh` 冷开，或 prompt 带非配额来源（如用户输入或用户排队 follow-up），一律通过 `ownedFirstTurnPromptGuidanceForRuntime` 原样发送完整 `input.prompt`。


## 8 KB MCP 输出门禁

无边界的工具返回会迅速污染模型上下文并稀释注意力。`packages/oar-runtime/src/mcp-result-gate.ts` 统一保证：

1. **默认精简**：超过 8 KB 的返回确定性截断，并附带可执行的钻取参数说明。
2. **无损钻取**：支持 JMESPath、行号范围、子串搜索与 `offset`/`nextOffset` 分块读取任意字节。
3. **3 次无效查询熔断**：连续 3 次对同一大输出做无效查询时主动熔断并提示修正策略。

## 相关决策

- [06. 模型、账号、限额与路由调度](/zh-cn/docs/architecture/06-models-accounts-and-routing/)
- [07. 存储模型、记忆、AutoDream 与技能](/zh-cn/docs/architecture/07-storage-memory-and-skills/)
