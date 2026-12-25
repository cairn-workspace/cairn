---
title: "07. 存储模型、记忆、AutoDream 与技能"
description: "单库 SQLite + Drizzle 域表与不可变迁移、双层 Markdown 记忆与 AutoDream 冲突治理，以及 Skills/MCP 全局同步。"
---

Cairn 使用单一 SQLite 数据库承载结构化控制面状态，搭配人类可直接审阅的 Markdown 记忆文件，并将 Skills 与 MCP 配置统一收敛同步到所有已连接 Runner。

## 存储领域模型

```mermaid
erDiagram
  TEAM ||--o{ PROJECT : owns
  TEAM ||--o{ MACHINE : enrolls
  TEAM ||--o{ MEMORY_ENTRY : retains
  PROJECT ||--o{ TODO : contains
  TODO ||--o{ BUILD : tracks
  BUILD ||--o{ SESSION : executes
  SESSION ||--o{ STREAM_RECORD : emits
  TEAM ||--o{ MCP_CONNECTOR : registers
```

| Schema 文件（`apps/server/src/db/schema/`） | 负责域表 |
|---|---|
| `core.ts` | 团队、用户、项目、路由规则与系统设置 |
| `builds.ts` | 任务、构建记录与运行历史触发器 |
| `chief.ts` | Coordinator 对话、回合、提问与唤醒记录 |
| `streams.ts` | OAR 会话、流式记录、追问与 Transcript |
| `machines.ts` | 注册 Runner、能力清单、凭据与配对设备 |
| `provider-state.ts` | 服务商、账号、订阅模型与 Token 用量 |
| `memory.ts` | 记忆元数据、纠正记录与反思教训 |
| `integrations.ts` | GitHub 连接、MCP 连接器、密钥与 IM 绑定 |
| `helpers.ts` | depth-1 助手会话状态与排队 |
| `notifications.ts` | 站内通知、Web Push 订阅与投递记录 |

数据库关键不变量：
- 所有表结构变更必须通过 `apps/server/drizzle/` 下的不可变迁移提交，由 `scripts/gates/drizzle-drift-gate.mjs` 和 `scripts/gates/migration-main-gate.mjs` 守卫。
- `OarSessionKind` 与 `OarSessionStatus` 由 SQLite 触发器（`apps/server/drizzle/0352_session_enum_guard.sql`）强校验，扩展枚举必须同步重建触发器。
- `apps/server/src/db/owner-where.ts` 统一实施团队与主人范围过滤。

## 记忆与 AutoDream 流水线

```mermaid
flowchart LR
  Correction["主人纠正 / 失败教训"] --> Write["memory-files.ts / memory-tools-vnext.ts"]
  Write --> Layout["memory-file-layout.ts (统一标记与正则)"]
  Write --> Cap["索引轮转 (200 行 / 25 KB; 主题文件 64 KB)"]
  Write --> Fts["cjk-fts5.ts (中英文 FTS5 索引)"]
  Layout --> Conflict["memory-conflict.ts (淘汰冲突旧条目)"]
  Layout --> Dream["memory-autodream.ts / memory-autodream-consolidate.ts"]
  Dream --> Recall["memory-recall.ts (下一轮相关任务自动召回)"]
  Correction --> Reflexion["reflexion.ts (失败教训注入重试)"]
```

- **布局与正则单一真源（`apps/server/src/services/memory/memory-file-layout.ts`）**：统一托管 `STALE_MEMORY_MARKER_RE`、`STRIKETHROUGH_BULLET_RE`、`TRAILING_PUNCT_RE` 与行哈希工具，消除 `memory-conflict.ts` 与 `memory-autodream-consolidate.ts` 之间的解析漂移。
- **无损检索**：`memory_search` 遵循 8 KB MCP 门禁与字节/行游标，配合 `apps/server/src/services/memory/cjk-fts5.ts` 覆盖中英文查询。
- **原子写入与受保护行**：`memory_write` 通过原子 `append`/`patch` 写入，轮转索引时完整保留主人受保护行。
- **子目录按需加载**：`apps/server/src/services/memory/subdir-agents-lazyload.ts` 仅在触及对应目录时注入局部 `AGENTS.md`。

## Skills 与 MCP 全局同步

- **Skills（`apps/server/src/services/integrations/skills.ts`、`skills-sync.ts`、`skills-discovery.ts`、`skills-home.ts`、`skills-integrity.ts`）**：托管于 `$CAIRN_HOME/skills`，绝不覆盖用户共享的 `~/.agents/skills` 或 `~/.claude/skills`；各 Runner 以只读方式汇总本地技能视图。
- **Runner 收敛（`apps/daemon/src/skills-mcp-sync.ts` 与 `apps/daemon/src/skills-mcp-sync/`）**：将技能、MCP 配置与指令同步到所有受支持 Harness（`fs-and-hash.ts`、`skills-directory.ts`、`mcp-and-converge.ts`、`instructions-and-cleanup.ts`）。
- **全局 MCP 连接器**：`mcp_connector` 行仅由主人管理（`mcp-servers.ts`、`mcp-servers-crud.ts`、`mcp-servers-oauth.ts`、`mcp-local.ts`），同步过程绝不自动插行；stdio 健康状态严格来自 Runner `machineAvailability` 上报。

## 相关决策

- [ADR-0003: 单控制面 SQLite WAL 数据库](/zh-cn/docs/adr/0003-sqlite-wal-single-control-plane/)
- [ADR-0005: 以 @cairn/shared 作为单一真源](/zh-cn/docs/adr/0005-shared-single-source-of-truth/)
