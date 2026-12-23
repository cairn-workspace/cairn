---
title: "15. 贡献者与本地工程指南"
description: "说明 Cairn 从隔离工作树开发、先红后绿测试、CI 棘轮门禁到 land.mjs 合并队列与线上健康验收的完整研发流程。"
---

本篇完整说明向 Cairn 贡献代码的端到端工程流程，覆盖本地启停、测试分层、全套 CI 棘轮门禁、合并队列入主与线上核验。

## PR 到生产环境管线

```mermaid
flowchart LR
  W["Worktree"] --> T["先红后绿"]
  T --> G["本地门禁"]
  G --> Q["land.mjs"]
  Q --> CI["CI + TLA+"]
  CI --> P["线上验收"]
```

## 本地常用命令（`package.json`）

安装依赖时始终禁用未授权的 postinstall 脚本：

```bash
pnpm install --frozen-lockfile --ignore-scripts
```

| 命令 | 用途 |
|---|---|
| `pnpm dev` | 通过 `concurrently` 同时启动 `@cairn/web`、`apps/server`、`apps/daemon` |
| `pnpm dev:web` / `pnpm dev:server` / `pnpm dev:daemon` | 按需单启某个子包做局部调试 |
| `pnpm --filter @cairn/site build` | 执行 GEO 质量门禁、构建 Astro/Starlight、渲染 `pele` SVG 并生成 Pagefind 与 sitemap |
| `pnpm typecheck` | 全仓 TypeScript 类型检查 |
| `pnpm lint` | 运行 Biome 格式与 Lint 检查 |
| `pnpm test` | 运行 Vitest 测试套件 |
| `pnpm test:changed` | 仅运行当前 Git 改动影响到的测试（`scripts/testing/test-changed.mjs`） |
| `pnpm cairn-eval` | 运行离线 Coordinator 与 Worker 行为评测 |
| `pnpm prepush` | 执行推送前校验（`scripts/release/prepush.mjs`） |

## 测试分层

| 层级 | 目录 | 校验内容 |
|---|---|---|
| 单元与契约 | `packages/shared/test/`, `apps/server/test/`, `apps/daemon/test/` | 纯 Schema 不变量、SSOT 注册表、状态语义 helper 与负对照 |
| 集成测试 | `integration/test/` | 真实启动的服务端、官网路由与链接检查（`integration/test/site-search.test.ts`） |
| 原生桌面端 | `apps/nsh/` | 原生组件、信号状态与更新边界 |
| 离线评测 | `eval/` | 确定性评估 Coordinator 编排与 Worker 执行闭环 |
| 形式化验证 | `docs/tla/` | `StepClaim.tla`、`MergeGate.tla` 及 9 个运行时生命周期模型的 TLC 检查 |

## CI 门禁与棘轮清单（`scripts/gates/`）

所有核心结构不变量都由 `.github/workflows/ci.yml` 中的脚本机械守卫：

| 门禁脚本 | 守卫的不变量 |
|---|---|
| `scripts/gates/oar-boundary-gate.mjs` | 仅允许 `packages/oar-runtime` 直接依赖 `@botiverse/oar` |
| `scripts/gates/oar-zero-stale-scan.mjs` | 防止已废弃的 OAR 标识或旧兼容垫片回流 |
| `scripts/gates/import-cycle-gate.mjs` | 阻止新增循环依赖（基线见 `scripts/gates/import-cycle-baseline.json`） |
| `scripts/gates/file-lines-ratchet.mjs` | 阻止热点文件突破行数上限（基线见 `scripts/gates/file-lines-baseline.json`） |
| `scripts/gates/type-escape-ratchet.mjs` | 阻止新增不安全类型逃逸（基线见 `scripts/gates/type-escape-baseline.json`） |
| `scripts/gates/magic-constants-gate.mjs` | 要求共享限额、错误码与协议标记统一收口到 `@cairn/shared` |
| `scripts/gates/comment-source-gate.mjs` | 阻止无理由的新增源码注释 |
| `scripts/gates/public-content-gate.mjs` | 拦截 diff 与提交信息中的私有额度、内部 ID 与敏感信息 |
| `scripts/gates/docs-path-gate.mjs` | 校验文档中所有反引号仓库路径、旧域名/仓库禁令、中英对等、自动同步与 `pele` Mermaid 语法 |
| `scripts/gates/site-config-gate.test.mjs` | 锁定 `site/`、README 与部署流均源自 `packages/shared/src/data/site-config.json` |
| `scripts/gates/perf-budget-ratchet.mjs` | 阻止放宽 `apps/web/perf/budgets.json` 中的前端性能预算 |
| `scripts/gates/issue-ref-gate.mjs` | 强制 PR 关联跟踪 Issue |
| `scripts/gates/allowlist-commit-gate.mjs` | 管控白名单修改，确保豁免项经过显式审阅 |
| `scripts/gates/lessons-freeze-gate.mjs` | 保持已冻结历史教训不可篡改 |
| `scripts/gates/nsh-surface-gate.test.mjs` | 守卫 `apps/nsh` 界面与更新模块边界 |
| `scripts/gates/nsh-feature-map.test.mjs` | `apps/nsh` 的每个页面、表单和组件都在功能地图里 |
| `scripts/gates/knip-production-gate.test.mjs` | 检测未使用的死代码文件 |
| `scripts/gates/no-cross-app-test-imports.test.mjs` | 防止跨独立应用的测试耦合 |
| `scripts/gates/workflow-concurrency.test.mjs` & `scripts/gates/workflow-scalars.test.mjs` | 守卫 GitHub Actions 并发策略与 YAML 引号规范 |

## 合并与上线验收规则

1. **隔离工作树**：不在干净的主检出目录直接编辑；每个任务开独立分支与 worktree，合入后立即删除。
2. **只走合并队列**：禁止直推 `main`，统一经 `node scripts/ops/landing/land.mjs` 排队合入（详见 `docs/ops/landing.md`）。
3. **核对真实线上**：合入后执行 `node scripts/ops/verify/agent-passage.mjs health --target prod`（详见 `docs/ops/production-checks.md`），涉及 `site/` 改动需确认 `site-deploy.yml` 绿灯。
4. **活文档同次更新**：修改 `docs/architecture/` 或 `docs/adr/` 后执行 `node scripts/docs/sync-site-architecture.mjs`，并同步补齐 `site/src/content/docs/zh-cn/` 对应中文页。

## 相关文档

- [01. 系统全景与部署拓扑](/zh-cn/docs/architecture/01-system-overview/)
- [10. 安全边界、形式化验证与运维](/zh-cn/docs/architecture/10-security-verification-and-operations/)
- [12. 协议契约、线协议 Schema 与性能预算](/zh-cn/docs/architecture/12-protocol-contracts-and-schemas/)
- [ADR-0005: @cairn/shared 单一真源](/zh-cn/docs/adr/0005-shared-single-source-of-truth/)
