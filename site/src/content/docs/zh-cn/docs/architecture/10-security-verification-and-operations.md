---
title: "10. 安全边界、形式化验证与运维"
description: "多层安全信任边界、secretbox 加密、TLA+ 形式化模型、20+ CI 棘轮门禁以及备份、systemd 与文档站发布体系。"
---

Cairn 会在用户自有机器上真实执行 Shell、Git 与外部工具调用。纵深防御由严格鉴权边界、加密密钥隔离、TLA+ 形式化模型、行为评估集与自动化棘轮 CI 门禁共同组成。

## 信任边界与安全控制

```mermaid
flowchart TD
  Untrusted["不可信输入 (网页 / 仓库 / MCP)"] --> Gate["8 KB 门禁与密钥脱敏"]
  Gate --> Agent["Worker Harness (隔离 Worktree)"]
  Owner["主人鉴权 (回环 / Tailscale / 密码)"] --> Server["apps/server (团队作用域 SQLite)"]
  Server --> SecretBox["secretbox.key (加密存储)"]
  Server --> Mint["infra/app-token-mint (GitHub 令牌)"]
  Agent -->|"按步审计读取"| SecretBox
  Agent -->|"Git 回执 + 绑定提交确认卡"| Owner
```

- **鉴权与 CSRF（`SECURITY.md`、`apps/server/src/system/owner.ts`、`owner-password.ts`、`apps/server/src/machines/paired-devices.ts`）**：严格区分主人完整权限与受限配对设备令牌，对环境会话强制 `Sec-Fetch-Site` / `Origin` 检查。
- **密钥隔离与防泄漏（`packages/shared/src/secret-redaction.ts`、`scripts/ops/security/secret-scan.mjs`、`scripts/gates/public-content-gate.mjs`）**：`secretbox.key` 永不进入备份；CI 运行 gitleaks 并拦截私有标识与额度敏感文本。
- **防命令/参数注入**：进入 Git 子进程的引用名在 `apps/daemon/src/oar-git-receipt/remote-landing.ts` 与 `git.ts` 中做严格白名单校验。
- **提示注入威胁模型**：详见 `docs/security/agent-isolation.md` 与红队自检 `scripts/security/redteam-verify.mjs`。

## 形式化验证与行为评估

| 层级 | 位置 | 校验范围 |
|---|---|---|
| TLA+ 合并门禁（历史） | `docs/tla/merge-gate/` | 已退役的早期本地合并门禁模型（`coverage.json` 已标记 `retired`），已由 `docs/tla/runtime/SquashAndPrMergeSettle.tla` 与 `merge-queue-invariants.test.mjs` 替代 |
| TLA+ 任务抢占（历史） | `docs/tla/step-claim/` | 已退役的早期任务认领与租约模型（`coverage.json` 已标记 `retired`） |
| TLA+ 运行时模型（现役） | `docs/tla/runtime/` | 追问生命周期、PTY、浏览器制备、Worktree 放置与 Git 密钥范围 |
| 行为评估集 | `eval/README.md`、`eval/suites/coordinator/` | Coordinator/Worker 行为、唤醒投递、`NEEDS_OWNER` 保护与离线处理 |
| 集成测试 | `integration/` | 站内搜索、`llms.txt` 全链接 HTTP 200 校验与跨包链路 |

## 核心 CI 棘轮门禁（`.github/workflows/ci.yml`）

| 门禁脚本 | 守护对象 |
|---|---|
| `scripts/gates/import-cycle-gate.mjs` | 零循环依赖（无基线 JSON） |
| `scripts/gates/file-lines-ratchet.mjs` | 1200 行大文件提醒（无基线 JSON） |
| `scripts/gates/type-escape-ratchet.mjs` | 禁止新增不安全类型逃逸（`type-escape-baseline.json`） |
| `scripts/gates/oar-boundary-gate.mjs` | 隔离 `@botiverse/oar` 并校验 `OAR_HARNESS_CATALOG` 一致性 |
| `scripts/gates/drizzle-drift-gate.mjs` | 拦截未生成迁移的 Schema 漂移 |
| `scripts/gates/public-content-gate.mjs` | 拦截额度比例、重置时间与私有 ID 泄漏 |
| `scripts/gates/site-config-gate.test.mjs` | 校验 `site-config.json` 与站点/README/工作流一致 |
| `scripts/geo/quality-gate.mjs` | 校验指南 frontmatter、内链、CLI 子命令与 JSON-LD |
| `scripts/ops/quality/run-s175-gates.mjs` | 特性清单、仿真与变异测试覆盖率 |

## 运维、备份与发布

- **合入队列（`docs/ops/landing.md`、`scripts/ops/landing/land.mjs`）**：禁止直推 `main`，全部提交通过合并队列与全绿 CI 入库。
- **运行中的产品检查（`docs/ops/production-checks.md`、`scripts/ops/verify/agent-passage.mjs`）**：合入后在隔离环境里走一遍主流程，每晚再用真实模型跑一次。
- **宿主机 systemd 单元（`infra/systemd/AGENTS.md`、`scripts/ops/deploy/install-host-units.sh`）**：统一管理 `deploy-build` 与 `eval` 单元。
- **备份与容灾（`docs/ops/database-backup.md`、`scripts/ops/deploy/backup-server-db.sh`）**：支持 `sqlite3 .backup`、附件同步、裸仓 bundle 与可选 Litestream 持续复制。
- **文档站发布（`.github/workflows/site-deploy.yml`）**：构建期渲染 `pele` Mermaid SVG 后发布至 Cloudflare Pages。评测集页面和 JSON 下载在构建时从 `eval/suites/` 读取同一份开发题。留出题和内部运行报告不随官网发布。官网可以在构建时保存 Stable 版本信息。Canary 会定期移除旧安装包，因此网站在下载时查询当前发布版本。安装帮助和重试沿用用户选择的平台和通道。

