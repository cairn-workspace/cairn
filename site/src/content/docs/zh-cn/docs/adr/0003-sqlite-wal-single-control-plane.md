---
title: "ADR-0003: 单控制面 SQLite WAL 数据库"
description: "采用内嵌 WAL 模式 SQLite + Drizzle 不可变迁移承载全部控制面真源，无需外部 PostgreSQL/Redis。"
---

- **状态**：已采纳（Accepted）
- **日期**：2026-12-23
- **关联专题**：[07. 存储模型、记忆、AutoDream 与技能](/zh-cn/docs/architecture/07-storage-memory-and-skills/)

## 背景

Cairn 是面向单人的本地优先产品，既要能零配置内嵌进桌面应用，也要能轻量自托管在单台 Linux 主机上。

## 决策

在 `apps/server` 内使用单一 WAL 模式 SQLite（`apps/server/src/db/client.ts`、`apps/server/src/db/schema/`），搭配纯文件 Markdown 记忆与技能目录。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| SQLite (WAL) + Drizzle | 零外部依赖；桌面端直嵌；原子 `.backup` 与可选 Litestream | 单写者控制面 | **采纳** |
| PostgreSQL + Redis | 多节点横向写入扩展 | 对单人桌面/家庭主机过于沉重 | 拒绝 |

## 影响与护栏

- 桌面与 Docker 部署共用同一套迁移历史（`apps/server/drizzle/`），由 `scripts/gates/drizzle-drift-gate.mjs` 与 `scripts/gates/migration-main-gate.mjs` 守护。
- `OarSessionKind` / `OarSessionStatus` 通过触发器（`apps/server/drizzle/0352_session_enum_guard.sql`）强校验。
- 备份与演练：`scripts/ops/deploy/backup-server-db.sh`、`infra/docker/litestream-config.mjs` 与 `infra/systemd/cairn-restore-drill.service`。
