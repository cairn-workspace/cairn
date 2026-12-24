# Cairn domain model and vocabulary

Canonical Chinese UI, English UI, and internal names (`packages/shared/src/phase.ts`, `packages/shared/src/records/`, `packages/shared/src/protocol/`).

## Core entities

| Chinese | English | Internal | Boundary / avoid |
|---|---|---|---|
| `团队` / `项目` | Team / Project | `team` / `project` | Top-level tenant (`team`) and work container (`project`). |
| `仓库` | Repo | `repo` | `githubRepo`, `localPath` (runs only on registering machine), or `hosted`. Avoid: `Workspace` (`~/.cairn/workspaces/<conversationId>` checkout only). |
| `任务` / `阶段` | Todo / Phase | `todo` / `phase` | Single work unit (`#seqNum`; no `Goal`, `issue`, `tag`, or title input—starts as `占位标题` ≤50 chars). Panel sections view `phase`; `done` is an action. |
| `运行` / `对话` / `方案` | Build / Conversation / Plan | `build` / `conversation` / `plan` | One run = one `conversationId` = one worktree + branch; `plan` is a card inside it. |
| `来源` | Source | `sourceKind` / `sourceRef` | `orchestration` (`chief:<uuid>`) on Coordinator-split child todos; empty otherwise. |
| `助手` / `共享` / `独立` | Helper / Shared / Isolated | `helper` / `workspaceMode` | Worker-invoked OAR subagent (`shared` = Worker worktree convention read-only; `own` = isolated worktree and branch); depth 1; never a top-level todo; no `fork`. |
| `内置子智能体` | Native subagent | `agentPath` | Harness-native subagent timeline inside a Worker session; read-only display, no separate `session` row. |
| `电脑` | Computer | `machine` / `computer` | The one word for a computer that runs tasks (`machine`, default `team.defaultMachineId`). `Runner` names only the background program on it (CLI, architecture docs). Retired: `执行机` (`scripts/gates/retired-words-gate.mjs`), `Agent` (410; use `routing_rule` + `work_policy`), `主力机`, `换绑`, `整机迁移`, `钉选`. |
| `归属机` | Home machine | `routing-rule.machineId` | Default target machine of a routing rule. Avoid: `绑定机`, `钉选`. |
| `Coordinator` / `Coordinator 面板` | Coordinator / panel | `chief` | Resident team agent on `/app` only (avoid `主管`, boss, `抽屉`, drawer, `竖板`, `悬浮窗`). |
| `记忆` / `技能` | Memory / Skill | `memory` / `skill` | Coordinator experience entries; `SKILL.md` folder granted by `work_policy`. |
| `服务商` / `模型` | Provider / Model | `provider` / `model` | Credential source (avoid `模型服务`, `模型提供方`) and selectable option. |
| `MCP 服务器` | MCP server | `mcpServer` | External tools granted to steps (external → step). |
| `团队密钥` / `API 密钥` | Secret / API key | `secret` / `apiKey` | Per-step write-only retrieval value vs `cairn_…` auth token (strictly separate). |
| `定时` / `通知` | Schedule / Notification | `schedule` / `notification` | Cron/one-shot trigger; desktop push + in-site unread. |
| `记录流` / `段` | Transcript / Segment | `transcript` / `segment` | Build stream; `msg-<stepId>-<n>` seals continuous `text`/`thinking` deltas at write side. |
| `Token 用量` | Token usage | `tokenUsage` | Accounting per build × model × token kind. |

## Status words

One word per state across all surfaces.

| State | Chinese | English | Avoid |
|---|---|---|---|
| connected | `已连接` | Connected | |
| not connected | `未连接` | Not connected | `没连上` |
| connecting | `正在连接` | Connecting | |
| cannot connect | `无法连接` | Cannot connect | `连不上`, `不可达`, `/\b[Uu]nreachable\b/`, `/\b[Bb]roken\b/` |
| online / offline (Runner) | `在线` / `离线` | Online / Offline | `掉线` |
| needs sign-in | `需要登录` | Needs sign-in | |
| needs authorization | `需要授权` | Needs authorization | |
| waiting for authorization | `等待授权` | Waiting for authorization | |
| a macOS grant on / off | `已允许` / `未允许` | Allowed / Not allowed | |
| state that could not be read | `无法读取` | Cannot read | |
| authorization revoked | `授权已撤销` | Authorization revoked | `授权已收回` |
| checking | `正在检查` | Checking | |
| not checked | `未检查` | Not checked | `还没检查`, `Not checked yet` |
| not started | `尚未开始` | Not started | |
| task running on a Runner | `运行中` | Running | `执行中` |
| task dispatched, not yet on a Runner | `排队中` | Queued | |
| expired | `已过期` | Expired | |
| unavailable | `不可用` | Unavailable | `用不了` |
| needs attention | `需要处理` | Needs attention | |
| failed to load | `未能加载` | did not load | `没加载`, `没能加载` |
| empty list | `暂无…` | No … | `还没有` |

## Copy register

Neutral written Chinese without softeners; English may use common contractions.

| Write | Instead of (Avoid) |
|---|---|
| `未能保存` / Could not save | `没能`, `没保存`, `没生成`, `没完成`, `没通过`, `没成功`, `没找到`, `没删`, `没改`, `没复制`, `没拍`, `没发` |
| `尚未` / `暂无` | `还没` |
| `运行`, `重新运行`, `继续运行` | `跑` |
| `获取` | `拿到`, `拿不到`, `没拿到`, `拿新` |
| `无法使用`, `无法运行`, `无法接收` | `接不了`, `跑不了` |
| `安装` | `装好`, `装上` |
| `无响应` | `卡住` |
| `未响应` | `没回` |
| `有误`, `填写有误` | `不对`, `填错` |
| `更换` | `换个` |
| `当前` | `这会儿` |
| `通常` | `多半`, `一般就好` |
| `即将` | `马上` |
| `均保留` | `都还在` |
| `已不存在` | `已经不在了` |
| `粘贴到` | `粘到`, `/(?<!粘)贴到/` |
| `执行任务` | `干活` |
| `请重试`, `请稍后重试` | `再试一次`, `稍后再试`, `重试一下` |
| `点击` | `点一下` |
| `API key` (a provider or app key) | `/API Key\b/`, `/(?<!API )\bkey\b(?=[^A-Za-z]*[\u4e00-\u9fff])/` |
| `电脑` / computer, `this computer` for `本机` | `执行机`, `/机器(?!人)/`, `/(?<!\{)\b[Mm]achines?\b(?![}：:])/` |
| `服务商` / provider | `模型服务`, `模型提供方` |
| (drop the filler) | `/\bjust\b(?! now)/` |
