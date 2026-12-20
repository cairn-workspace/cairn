# 分层 Worker：Coordinator 只路由，Worker 负责实现，助手由 Worker 调用（2026-12-12）

> **Status**：已落地（approved by owner 12-12，P0–P6 全部完成；s207 已退役 `Agent Profile` 与隐藏 `routing_rule.use='session'`，统一由 `常用模型` `team_top_models` 驱动 Coordinator `dispatch_task(model)` 与 Worker `call_helper` / `list_helper_options` 的模型池）。当前行为以 `docs/oar-vnext.md` 与代码为准。 网页端的助手界面（任务列表子行、助手药丸里的助手区、助手详情页）已于 12-20 删除：没有任何入口会取助手会话，只保留内置子智能体只读区；下文 P4 与「任务列表带子行」等网页描述作废。
> **Scope**：Coordinator → Worker → 助手 三层的概念、数据、流程、失败行为、界面、分期。不含实现。
> **Evidence labels**：每条事实标 **实测**（读过代码或源码）或 **推断**（由实测事实推出，未亲手验证）。
> **Reference**：Paseo（`getpaseo/paseo` @ `49c2dcf`），owner 12-12 指示「直接跟 Paseo，不跟 OpenBot」。

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| (a) harness 内置子智能体、(b) 在 Worker 自己 worktree 里的助手、(c) 在自己 worktree 里的子任务，是三个概念吗 | **两个概念加一根轴。** (a) 是内置子智能体，只读展示。(b) 与 (c) 合并为「助手」：一个 OAR subagent 会话，唯一差别是工作区轴 `shared`（Worker 的 worktree，只读）或 `own`（自己的 worktree 与分支）。 |
| 为什么不把 (c) 留成子任务（子 todo） | 子 todo 要进 owner 的任务列表、要走 ship、要 Coordinator 路由。助手的产出由 Worker 合并，owner 不逐个验收。`task_dag` 已于 12-08 被 owner 否决（1B），子任务只会把它换个名字带回来。 |
| Coordinator 还做什么 | 选人（profile、执行机）、派 `dispatch_task`、`steer_task` / `stop_task` / `inspect_task` 只作用于 Worker、把结果转述给 owner。不再看助手、不合并分支、不被助手唤醒。 |
| Worker 怎么选助手 | 调 `list_helper_options` 看 team 的 profile 与本机可用项，再 `call_helper`。profile 只是推荐，不是白名单，任何已安装且已登录的 harness 与模型都可用。 |
| 限额 | 深度 1；每台 Runner 同时运行数按机器规格定；超出的助手排队，不拒绝；卡住的助手由 OAR 停顿检测发现并停掉，通知 Worker。大任务由 Coordinator 拆成跨机的多个顶层任务。 |
| 助手能用哪些 harness | Cairn 支持的任意 runtime：OAR 的每个 runtime 加任意 ACP agent；不假定只有今天的 6 个。ACP 助手另列一行跟踪（第 3.4 节、P0、P2）。 |
| 谁托管助手进程 | Runner 自己托管 `@botiverse/oar/agents` 的 `createSubagents`，经 HostTools 暴露给 Worker。不让 Worker 的 harness 自己起 `oar mcp`（会让助手脱离 Cairn 的记录流、账号、worktree 与限额）。 |

## 1. 事实基线

| # | 事实 | 标注 |
|---|---|---|
| F1 | Cairn 现在不用 `@botiverse/oar/agents`：`apps/` 与 `packages/` 下没有 `createSubagents` 或 `oar/agents` 的引用。daemon 只从 `@botiverse/oar` 取少数 runtime 与类型。 | 实测 |
| F2 | `createSubagents(options)` 给出 `spawn / send / wait / next / onReport / onTask / tasks / close`。`SpawnOptions` 含 `runtime, task, name, cwd, model, effort, serviceTier, resume, env`。拒绝是带类型的值：`unknown_runtime, not_installed, depth_limit, running_limit, open_failed, rejected, closed`。 | 实测 `dist/agents/types.d.ts` |
| F3 | 子进程深度走 `OAR_SUBAGENT_DEPTH`，默认 `maxDepth = 1`、`maxRunning = 4`；`maxRunning` 只数这个 crew 里的子会话。 | 实测 [subagents spec](https://github.com/botiverse/oar/blob/main/docs/spec/subagents.md) |
| F4 | 每个子会话每结束一轮产生一条 `SubagentReport`（outcome、text、`sessionId`、log）。`formatReport / parseReport / reportOrigin` 可在不含 Node 的宿主里用，`Session.deliver` 会叫醒空闲的父会话。 | 实测 spec |
| F5 | crew 把每个子会话作为 task 报告（`task_started/updated/ended`，带 `childSessionId`），形状与 runtime 自己的后台任务相同，可画成同一个面板。 | 实测 spec |
| F6 | crew 的未读列表、`running` 计数都在进程内存里。进程退出即失。 | 推断（spec 未说持久化，API 无持久化入口） |
| F7 | OAR 子会话默认拥有其 cwd 内的完整权限（claude `--dangerously-skip-permissions`，codex `danger-full-access`）。所以「共享 worktree 只读」不能靠 OAR 强制。 | 实测 spec「Permissions」 |
| F8 | 原生子智能体用 `agentPath` 归属记录；`AttributionTier` 为 `none / opaque / attributed / nested`。`devin / antigravity` 为 `opaque`，`pi` 为 `none`；`claude` 的子智能体花费不计入总量。 | 实测 `contracts/session.d.ts`，`docs/oar-vnext.md` §3.3 |
| F9 | Cairn 的 `dispatch_task` 只有 Coordinator 能调，参数为 `title, prompt, projectId, machineId, clientMessageId`，**没有 runtime/model/profile 参数**；runtime 由 `resolveWorkerRoute` 按 team 路由决定。`steer_task / stop_task / inspect_task` 同在 Coordinator 工具集。 | 实测 `oar-coordinator-mcp.ts`、`oar-worker-dispatch.ts` |
| F10 | `session` 表 `kind` 只有 `coordinator \| worker`，没有父会话列；有 `parentChiefThreadId`（指向 Coordinator 线程，不是 Worker）。 | 实测 `db/schema/streams.ts` |
| F11 | 网页的 `agentPath` 只作展示：`stream-model.ts` 把它挂在每条展示记录上，`trace-stream-adapter.ts` 使用。 | 实测 |
| F12 | owner 12-08 决定 1B：删除 `task_dag / task_dag_node`，编排留给模型与扁平的 `dispatch_task / steer_task / stop_task / inspect_task`，并发 Worker 的完成合并为一次 Coordinator 唤醒。`create_subtask` 在 §3.2 仍作为 HostTool 占位名出现。 | 实测 `docs/oar-vnext.md` §9.1 |
| F13 | `ask_user` 由 Worker 直通 owner；Worker 向 owner 汇报只经 Coordinator。 | 实测 `docs/oar-vnext.md` |
| F14 | Runner 已有账号层：`runner-accounts.ts`，各 vendor 用隔离的 config 目录经 `SessionOptions.env` 注入（决定 6A）。订阅间自动换号，换到按量付费 API key 前要 owner 确认（决定 4A）。 | 实测 `runner-accounts.ts`、`docs/oar-vnext.md` §9 |
| F16 | `@botiverse/oar/observe` 导出 `reduceStatus`（折叠记录得到 `AgentStatus`）与 `observeStalls(session, {stallAfterMs, onStall})`：运行中的一轮静默超过阈值时每个静默期触发一次，下一条记录重新武装；「停顿意味着什么」由宿主决定。`AgentStatus` 的 running 带阶段（`waiting_model / thinking / responding / compacting` 或打开中的工具调用）。 | 实测 `dist/observe/stall-observer.d.ts`、`agent-status.d.ts`、`contracts/status.d.ts` |
| F17 | `@botiverse/oar/brands` 导出 `runtimeBrandIcon(brand, theme)`（`light/dark`，离线 data URI）与 `runtimeBrands`；资源在包内 `assets/brands`。 | 实测 `dist/brands.d.ts` |
| F18 | `HarnessRuntime` 现为 `claude, codex, antigravity, devin, opencode, pi, acp`，即 6 个 OAR runtime 加一个通用 `acp`。OAR 刻意不带通用 ACP runtime，ACP agent 走 Cairn 自己的适配器（`apps/daemon/src/runtime/acp/`，配置 `~/.cairn/acp.json`）。`createSubagents` 的 `runtimes` 选项只要求 `get(id): Runtime`。 | 实测 `records/stream.ts`、`docs/oar-vnext.md` §2.1、`dist/agents/types.d.ts` |
| F15 | CONTEXT 已把 `Agent` 列为退役词；「来源 orchestration」是 Coordinator 拆出的同级 todo，不是父子。 | 实测 `CONTEXT.md` |

### Paseo 里取用的做法

| 取用 | 出处 | 在 Cairn 里的对应 |
|---|---|---|
| 「工作区决定在哪干，agent 的父子关系决定谁拥有这份活」；子 agent 默认用调用者的工作区，传 `workspaceId` 才换，换了仍属于父 | [public-docs/mcp.md「Mental model」](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/public-docs/mcp.md) | 助手 = 父子关系；`shared / own` = 工作区轴，两者正交 |
| Paseo 子 agent 与 provider 原生子智能体分两类：前者是完整会话可对话、可控，后者是只读时间线、生命周期归 provider | [public-docs/orchestration-workflows.md「Where the work appears」](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/public-docs/orchestration-workflows.md) | 助手 vs 内置子智能体，正是 (b/c) vs (a) |
| 原生子智能体「不放进 AgentManager」，用单独描述符与时间线流，客户端只把展示行并进同一个 track | [docs/agent-lifecycle.md「The subagents track」](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/docs/agent-lifecycle.md) | 内置子智能体不建 `session` 行，只从 `agentPath` 画行 |
| 父归档时级联归档子 agent（「别让子 agent 群活得比编排者久」） | 同上「Archive」 | 停止/归档 Worker 时先停助手再停 Worker |
| 完成通知默认回到创建者，`steer` 进入运行中的一轮，不支持 steer 的 provider 退回排队；一条消息先落盘再回执 | 同上「Relationships」 | `call_helper` 默认通知父；报告先入库再投递（第 6 节 `helper_report`） |
| 父记录保存在 label `paseo.parent-agent-id` | [packages/protocol/src/agent-labels.ts](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/packages/protocol/src/agent-labels.ts) | `session.parentSessionId` 列 |
| agent profile：provider、模型、模式、思考等级、系统提示加「When to use」备注；编排 agent 读备注选 profile；`create_agent` 本身要显式 `provider/model` | [public-docs/agent-profiles.md](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/public-docs/agent-profiles.md)、[public-docs/mcp.md「Agent profiles」](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/public-docs/mcp.md) | `agent_profile` 表，`list_helper_options` |
| 工作者 profile 用 `paseoTools.disabledTools` 去掉 `create_agent`，以此止住往下派 | 同 mcp.md「Limit Paseo tools by provider」 | 助手会话不暴露 `call_helper`（深度 1 靠不给工具，不靠数字） |
| 有活的后代时，空闲运行时不被回收；runtime 死在两轮之间要登记为失败 | 同 agent-lifecycle「Runtime residency」 | 有运行中助手的 Worker 不进 `warm_idle` 回收 |
| 调用者只能对自己的后代动作：`assertDescendant` 沿父 label 一路向上找调用者，找不到即拒绝；owner 策略放行一切。Paseo 的 agent 工具集是 `create_agent / send_agent_prompt / get_agent_status / cancel_agent / kill_agent / archive_agent`，`notifyOnFinish` 默认开，**只有用户**能 detach | [agent-caller-policy.ts](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/packages/server/src/server/agent/agent-caller-policy.ts)、[public-docs/mcp.md「Agents」](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/public-docs/mcp.md) | `stop_helper / send_helper / merge_helper` 只对本 Worker 的助手有效，服务端按 `parentSessionId` 校验 |
| 子 agent 的权限模式不得高于调用者：创建时解析父的模式，跨 provider 时按「无人值守」档位对应，拒绝更宽松的请求 | [create-agent-mode.ts](https://github.com/getpaseo/paseo/blob/49c2dcfebfe35a17a16ee6546f773b21b5743173/packages/server/src/server/agent/create-agent-mode.ts) | 助手的权限不得高于 Worker（第 3.3 节「权限不外扩」），弥补 F7 里 OAR 默认全权限的缺口 |
| 编排模式是建在这套原语上的 skill，不是内核功能：`paseo-handoff`（按 profile 备注选人，带简报交接）、`paseo-committee`（两个不同厂商的 agent 并行出方案，先读 `list_profiles`）、`paseo-advisor` | [skills/](https://github.com/getpaseo/paseo/tree/49c2dcfebfe35a17a16ee6546f773b21b5743173/skills) | 复审、委员会这类模式写成 Worker 提示里的做法，不加内核概念 |
| 子 agent 在 track 里计数、点开成标签页；原生子智能体只读 | 同 agent-lifecycle「The subagents track」 | 第 7 节界面 |

**没有取用的 Paseo 做法**：

- **Detach（让子 agent 变成顶层）**。Cairn 的助手永远挂在父下，一条路径，不留「脱离」状态。
- **子 agent 之间互发消息（`send_agent_prompt` 任意 id）**。助手只与父对话，Cairn 不开横向通道。
- **OAR `fork`（从某一步重试）**：owner 12-12 已取消，本设计全程不使用 `SessionOptions.fork`，助手失败后只有 `resume` 或另派新助手两条路。
- **Paseo 没有 Coordinator**，顶层 agent 同时是编排者。Cairn 保留 Coordinator 只路由，这是 owner 的形状，不是 Paseo 的。
- **深度**：Paseo **没有深度上限**（实测：对 `packages/server/src`、`packages/protocol/src`、`docs`、`public-docs`、`skills` 搜 `maxDepth / depth limit / spawnDepth` 等，只命中无关的目录遍历与 Claude 重放排序用的 `spawnDepth`；`resolveAgentLineage` 沿父链上行时只用 visited 集合防环，不限层数）。它靠两样东西止住无限派活：按 provider 去掉 `create_agent` 工具（`paseoTools.disabledTools`），以及归档级联。Cairn 用 OAR 的 `maxDepth` 加「助手不给 `call_helper`」，比 Paseo 多一道数字保证。

## 2. 概念对照

| | (a) 内置子智能体 | **助手 · 共享**（原 (b)） | **助手 · 独立**（原 (c) 的实现部分） | 任务（todo + Worker） |
|---|---|---|---|---|
| 谁创建 | harness 自己（Claude `Agent` / Codex `spawn_agent`） | Worker 经 `call_helper` | Worker 经 `call_helper` | Coordinator 经 `dispatch_task` |
| 进程 | 与父同一个 harness 进程 | 独立 harness 进程（可换 harness 与模型） | 同左 | 独立 Worker 进程 |
| 有 Cairn `session` 行 | 否 | 是，`kind='helper'` | 是 | 是，`kind='worker'` |
| 谁能对话 | 无人，只读时间线 | Worker；owner 也可直接对话 | 同左 | owner、Coordinator |
| 工作区 | 父的 | Worker 的 worktree，**只读契约** | 自己的 worktree 与分支，从 Worker 当前 HEAD 起 | 自己的 worktree 与分支，从 base 起 |
| 产出去哪 | 并入父的文字 | 文字报告 | 报告加分支与 `headSha`，由 **Worker** `merge_helper` 并入自己的分支 | 经 ship 进 integration |
| 谁验收 | Worker | Worker | Worker | owner（经 Coordinator 转述） |
| 出现在任务列表 | 否 | 父行下的「助手」子行 | 同左 | 顶层行 |
| 出现在 Worker 页 | 「内置子智能体」区，只读 | 「助手」区 | 同左 | 页面本身 |
| 能再往下派 | 由 harness 决定，Cairn 不管 | 否（深度 1） | 否 | Worker 可调 `call_helper` |
| 停止 | 仅在 runtime 声明 `stopTask` 时可停单个 | 单停或随父级联 | 同左 | Coordinator `stop_task` / owner |
| 花费归属 | 并入父，tier 为 `opaque / none` 时不拆，`claude` 子花费不计 | 助手自己的用量 | 同左 | 自己的用量，加助手合计 |
| 持久性 | 随父进程 | 服务端行加报告库，重启可恢复显示 | 同左，另保留 worktree | 同左 |

三问判别，用来在评审时区分三者：**它有没有自己的 Cairn 会话**（有 → 助手或任务，无 → 内置）、**产出由谁并入**（Worker → 助手，owner → 任务）、**它出现在哪**（Worker 页内 → 助手/内置，任务列表顶层 → 任务）。

### 2.1 测试「所有助手都是 OAR subagent，工作区模式是唯一差别」

结论：**成立，且加一条限定。** 差别有三处，都落在工作区轴上，没有第二个独立概念：

1. `shared`：不建 worktree，不建分支，不会有合并。契约是只读。
2. `own`：建 worktree 与分支，有合并与垃圾回收。
3. 写权限：`shared` 一律只读（见 3.3）；要写就用 `own`。这样「是否会碰 Worker 的文件」只由一个字段决定。

被否的另一种拆法（把 (c) 做成子 todo）与理由见 0 节。被否的第三种（助手既可共享又可写）：共享写要么需要租约与互锁，要么放任并发改同一棵树，这两种都是补丁，不是一条路。

## 3. 设计

### 3.1 三层职责

| 层 | 做 | 不做 |
|---|---|---|
| Coordinator | 选 profile 与执行机；**把大任务拆成跨机器的多个顶层任务**；`dispatch_task`；对 Worker 的 `steer_task / stop_task / inspect_task`；转述结果给 owner | 选助手、读助手报告、合并分支、被助手唤醒、替 Worker 回答 `ask_user` |
| Worker | 实现；决定要不要助手、选哪个 harness/模型、给什么任务、读报告、合并、验收、写最终汇报 | 往 owner 直接汇报（只经 Coordinator）；派第二层助手 |
| 助手 | 完成 Worker 给的一块活，每轮回一份报告 | 与 owner 或 Coordinator 对话；再派助手；ship |

Coordinator 的两个新增：一是拆大任务（见 3.5、3.6），二是`dispatch_task` 加可选参数 `profile`，另加 `list_profiles`。理由：owner 要的是「Coordinator 决定谁来干」，而现在 F9 里 Coordinator 无法选 harness 与模型。profile 与助手共用同一张表（`roles` 标 `worker` / `helper`）。

### 3.2 谁托管、怎么调

```
Worker 的 harness ──HostTools (loopback, 每会话 bearer)──▶ Runner
                                                            │ 1. 向 server 申请 admission（限额、金额闸、写行）
                                                            │ 2. createSubagents().spawn({runtime, model, cwd, env, task})
                                                            │ 3. crew.onTask / child.session 记录 → 推流到 server（助手自己的记录流）
                                                            ▼
                                               crew.onReport → server helper_report 入库 → parent.deliver(formatReport)
```

- **实测** `Subagent.session` 是完整 `Session`，记录流可订阅，所以助手可以走与 Worker 同一条记录泵（决定 1A 的批量泵），不需要新通道。
- 为什么不用 `oar mcp`：它把 crew 放在 harness 自己拉起的子进程里，Cairn 看不到该 crew 的会话、账号、worktree 与限额。HostTools 是 vNext 已定的唯一 Runner MCP 面（§3.2），助手工具归入同一面，不开第二面。**推断**。
- HostTools 新增，替换 §3.2 里 `create_subtask` 的占位：

| 工具 | 作用 |
|---|---|
| `list_helper_options` | 本机已安装并已登录的 runtime、模型、team profile 与备注、剩余额度（并发、总数） |
| `call_helper({profile? \| runtime+model?, effort?, task, name, workspace: 'shared'\|'own'})` | 立即返回 `helperId` 或带类型的拒绝 |
| `send_helper(id, text, mode)` | `followup / steer / queue`，OAR `send` |
| `answer_helper(id, text)` | 回答助手的 `ask_user` |
| `merge_helper(id, how: 'merge'\|'squash'\|'cherry-pick')` | 仅 `own`；在 Worker 的 worktree 里合并助手分支 |
| `stop_helper(id)` | interrupt 并 close；以下 `send/answer/merge/stop` 均只对本 Worker 自己的助手有效（Paseo `assertDescendant`） |
| `list_helpers` | 状态、未读报告、分支、`headSha` |

助手会话的 HostTools 不含 `call_helper / merge_helper`，所以深度 1 是结构保证，同时仍用 OAR 的 `OAR_SUBAGENT_DEPTH` 做第二道。

### 3.3 工作区、分支、合并

**权限不外扩**：助手的权限模式不得高于 Worker（取自 Paseo 的 mode ceiling）；Worker 为受限模式时，`call_helper` 对支持该档位的 runtime 传入同档，不支持的 runtime 返回拒绝，不静默放宽。具体档位映射在 P0 探测。**推断**

**共享助手**：cwd 即 Worker 的 worktree。契约只读，靠三层：提示里写明；runtime 若在 `SessionOptions` 提供只读模式则启用（**待 P0 逐个 runtime 探测**）；每轮报告前后各算一次 `git status --porcelain` 加 diff 哈希，不一致则报告首行加 `共享区被修改：<文件>`，session 标 `sharedWrite=true`。**绝不自动回滚**（不替 Worker 删它的文件）。F7 说明 OAR 无法强制，所以这是检测加告知，不是防护，文档与界面都不写「只读」二字作保证，写「约定只读」。

**独立助手**：
1. 起点：Worker 当前 `HEAD`。若 Worker 工作区有未提交改动，`call_helper` 默认拒绝并提示先提交；传 `includeUncommitted: true` 时 Runner 用临时 index（`GIT_INDEX_FILE`）造一个快照提交放在 `refs/cairn/h/<helperId>/base`，不动 Worker 的 index。
2. 建 `git worktree add <runner 工作区根>/<task>/h-<n> -b <worker 分支>-h<n> <起点>`。
3. 助手只提交到自己分支。每轮报告带 `branch`、`headSha`、`diffstat`（复用现有 git receipt 形状，**推断** `oar-git-receipt.ts`）。
4. **并入由 Worker 做**：`merge_helper` 在 Worker 的 worktree 内执行。冲突时 Runner 中止合并并返回冲突文件，Worker 用 `merge_helper({resolveInPlace:true})` 保留冲突标记自己解决再提交。Coordinator 与 Runner 都不自动合并。
5. 多个独立助手按 Worker 调用顺序依次合并，不做并行扇入（1B 已否决自动扇入）。
6. 助手分支不推、不开 PR、不 ship。ship 仍只发生在 Worker 分支上，沿用现有 ship 流到 integration。
7. 垃圾回收：Worker 任务终态且 ship 完成后删助手 worktree 与分支。未并入的助手尖端保留为 `refs/cairn/h/<helperId>/tip`，随任务归档删除。任务未终态时 worktree 被钉住不回收（沿用 vNext 的 worktree GC pinning 思路）。

### 3.4 选 harness、模型、账号

- **任意 harness、任意模型可用。** 助手的 harness 是 Cairn 支持的任一 runtime：OAR 的每个 runtime 加任意 ACP agent（F18），文档与代码都不写死「今天这 6 个」；新增的 OAR runtime 靠 `list_helper_options` 自动出现，不改设计。**ACP 助手另列跟踪**：Cairn 的 ACP 适配器不在 OAR 的 runtime 注册表里，要让 `createSubagents` 能起它，需要一层包成 OAR `Runtime` 形状的适配并放进传给 `runtimes` 的注册表（**推断**，P0 探测可行性，P2 实现）；做不到的 ACP agent 在 `list_helper_options` 里显示为不可用并写明原因，不静默缺席。
- **任意模型可用。** `agent_profile` 是推荐，不是白名单。`call_helper` 也接受裸 `runtime + model`；唯一的门是「本机已安装且已登录」，由 Runner 返回 `not_installed` 或 `needs_login`。
- profile 字段：`name, runtime, model, effort, accountId?, notes（何时用）, roles（worker/helper）, meteredApproved`。
- 账号：默认取 Worker 同 vendor 的当前账号，不同 vendor 取该 vendor 在本机的默认账号（`runner-accounts`）；config 目录经 `SessionOptions.env` 注入，与 Worker 隔离（6A）。
- 金额闸：落到按量付费 API key 的助手，要么 profile 已被 owner 标 `meteredApproved`，要么 `call_helper` 返回 `needs_owner` 并走现有「需要你」确认（4A）。订阅账号之间的自动换号沿用现有逻辑，不为助手另写一套。
- Coordinator 的 profile 选择与 Worker 的选择读同一张表同一份备注（Paseo 同款）。

### 3.5 限额、排队与卡住

| 项 | 规则 | 谁执行 | 依据 |
|---|---|---|---|
| 深度 | 1：助手不能再派助手 | 不给工具（主）加 `OAR_SUBAGENT_DEPTH`（备） | F3，Paseo「disabledTools」做法 |
| 每台 Runner 同时运行的助手 | **按机器规格定**，用该 Runner 已上报的 CPU 核数与内存折算（初始公式 `max(2, min(⌊核数/2⌋, ⌊总内存/2GiB⌋))`，P2 用真实负载实测后定稿）；Worker 本体不占这份名额 | 服务端 admission（权威）；该 Runner 的 crew `maxRunning` 设成同值，保证 OAR 自己的 `running_limit` 不会先触发 | F3；公式为**推断** |
| 超出上限 | **排队，不拒绝**。`call_helper` 立即返回 `{helperId, state:'queued', position}`；名额空出时按「各 Worker 轮流」出队，所以一个 Worker 的 30 个助手不会饿死别的 Worker；排队中的助手只有 `session` 行（`status='opening'`、`queuedAt`），没有进程 | 服务端 | 新增 |
| 每个任务的助手总数、单轮墙钟 | **不设上限**（owner 12-12 删除） | — | — |
| 卡住 | Runner 对每个运行中的助手用 `observeStalls` 加 `reduceStatus` 监控（F16）：当前一轮静默超过阈值才算卡住。阈值按阶段分：模型等待、思考、输出阶段用较短值；有工具调用打开时用较长值，避免误杀长时间的构建。初始值 10 分钟与 30 分钟（**推断**，P0 与 P2 用真实 runtime 的静默分布校准）。触发后 Runner 先 `interrupt`，再向父投递一份 `failed(stalled)` 报告，带 `silentForMs`、`lastRecordKind`、卡在哪个阶段；父决定 `resume`、另派或自己做 | Runner | F16 |
| 实时花费 | 每个助手行与任务行实时显示 token（按量账号显示金额）；不设额度闸，owner 看得见，需要时手动停 | 记录流折叠，网页 | 3.8 |
| API key 助手 | 须批准（3.4 的 `meteredApproved` 或逐次确认） | 服务端 | 决定 4A |
| 大任务 | 不靠加助手数硬扛：由 Coordinator 拆成多个顶层任务，分到不同机器，每个任务有自己的 Worker 与 Runner 名额 | Coordinator | 3.6 |

排队不吞消息：父停止时排队中的助手一并取消（行标 `interrupted`，`reason=parent_stopped`）；server 重启后排队状态从库里恢复。

### 3.6 放置

助手永远与父在同一台 Runner：它们要共享同一个文件系统（共享助手要读父的 worktree，独立助手要从父的仓库建 worktree）。跨机的助手需要把 worktree 搬过去，那正是 12-08 被否决的跨机 WIP 打包与扇入。想要另一台机的算力或登录态时，Worker 在报告里提出，由 Coordinator 另派一个**同级任务**。这是一条明确的边界，不是遗留。「大任务」同理：不是给一个 Worker 派几十个助手，而是 Coordinator 拆成若干顶层任务落到多台机器（那是它本来的路由职责，沿用 1B 的扁平 `dispatch_task`，不引入 DAG）。

### 3.7 停止与转向的级联

| 动作 | 效果 |
|---|---|
| owner 或 Coordinator 停 Worker | Runner 先 interrupt 并 close 所有助手（标 `interrupted`, `reason=parent_stopped`），再停 Worker。顺序是子先父后，避免子的报告在父停止后唤醒它。随后到达的报告落库，标 `undelivered_parent_stopped`，不投递。 |
| owner 停单个助手 | 该助手 interrupt 并 close；父收到一份 `aborted` 报告，父继续。 |
| `steer_task` | 只转向 Worker。Coordinator 不能转向助手。 |
| owner 在助手页发消息 | 直达助手（`steer`，不支持则 `queue`）；父下一次读取时看到一行「owner 对助手 X 说了：…」（走 `reportOrigin`）。 |
| Worker `stop_helper / send_helper` | 同上，OAR 对应方法。 |
| 内置子智能体 | 不参与级联（随父进程死）。界面仅当 runtime 声明 `stopTask` 时给单个停止按钮。 |
| Worker 回收（`warm_idle`） | 有运行中助手或未投递报告时不回收。 |
| Worker 的一轮结束但助手仍在跑 | 任务不标终态，Coordinator 不被唤醒；报告到达后 `deliver` 叫醒 Worker，Worker 收尾后才算完。唤醒合并沿用 1B 的 1500ms 兄弟窗口，并加一条：存在运行中助手或未投递报告则不放行。 |

### 3.8 花费

- 每个助手是自己的 `session`，用量由记录流折叠（vNext §3.1 的 ViewCheckpoint 累计 token），**不依赖** `agentPath` 归因，所以 `claude`、`devin`、`pi` 当助手时花费都是完整的。这同时是 (a) 的缺口（F8）的补救：要精确计费的活就别用内置子智能体。
- 任务总量 = Worker + Σ 助手；内置子智能体只在 `attributed / nested` 时拆分，否则界面写「内置子智能体未拆分」，不编造数字。
- 订阅账号只显示 token 与账号名；按量账号才显示金额。
- 金额闸见 3.4。
- 实时：用量随记录流逐条折叠，助手行与任务行在运行中就显示在涨的 token（P4 沿用现有流更新，不轮询）。

### 3.9 `ask_user`

助手的 `ask_user` **不直通 owner，进父**：Runner 把它作为阻塞调用转成给父的消息 `[助手 X 提问] …`，用 `deliver` 叫醒或排队进父的当前轮。父用 `answer_helper` 回答；父自己需要 owner 时调自己的 `ask_user`（直通 owner，F13 不变）。理由：助手属于 Worker 的实现，owner 不认识也不该被不认识的会话打扰；owner 仍可打开助手页看到该问题并直接回复（等同对助手 `steer`）。父被停则助手随之被停，悬挂的提问随之结束。

### 3.10 失败行为

见第 5 节边界表，每行附测试。

## 4. 一个完整场景

owner 在 Coordinator 对话里说：「给设置页加深色模式开关，让 Codex 复审，再让 Claude 补测试。」

| 步骤 | 层 | 发生什么 | 标注 |
|---|---|---|---|
| 1 | Coordinator | 读 `list_profiles`，选 `界面实现 · Claude Sonnet`，调 `dispatch_task({profile, projectId, machineId: 'mini', prompt})`。不提 Codex 怎么调，只在 prompt 里写「需要独立复审与测试」。 | 新增 `profile` 参数，P3 |
| 2 | Server | `dispatchOarWorker` 写 `todo`（#57「设置页深色模式开关」）与 `session`（W，`kind=worker`，runtime claude）。任务列表出现顶层行。 | 现有路径 |
| 3 | Runner | 建 Worker worktree 与分支，起 Claude，挂 HostTools（含助手工具）。 | 现有加新增工具 |
| 4 | Worker | 实现开关，提交一次。调 `list_helper_options`，看到 `复审 · Codex`（备注：独立复审）与 `测试 · Claude`。 | P2/P3 |
| 5 | Worker → Runner → Server | `call_helper({profile:'复审 · Codex', workspace:'shared', task:'只读复审 HEAD 的差异，不改文件'})`。Runner 向 server 申请：深度 0→1 通过；Runner 有空名额，直接起（否则返回 `queued`）；该 profile 为订阅账号，无需确认。Server 写 `session` H1（`kind=helper`、`parentSessionId=W`、`workspaceMode=shared`）。Runner `spawn({runtime:'codex', cwd: W 的 worktree, env:{OAR_SUBAGENT_DEPTH:'1', CODEX_HOME:…}})`，立即返回。 | 第 3.2 节 |
| 6 | Worker | 再调 `call_helper({profile:'测试 · Claude', workspace:'own', task:'为开关补测试，只提交到你的分支'})`。H2：建 worktree 与分支 `…-h2`，起点为 W 的 HEAD。 | 3.3 |
| 7 | Worker（harness 内） | 另用 Claude 自带 `Agent` 工具做一次代码检索。这是内置子智能体：无 `session` 行，记录带 `agentPath`。 | F8 |
| 8 | Worker | 本轮结束，等助手。Server 不把任务标终态；任务行显示「运行中 · 2 个助手」；Coordinator 未被唤醒。 | 3.7 |
| 9 | H1 → Server → Worker | H1 一轮结束。Runner 写 `helper_report(H1, turn 1)`（唯一键 `(helperSessionId, turn)`），再 `parent.deliver(formatReport)` 叫醒 W。W 读到两条意见；Runner 比对共享区哈希未变。 | 3.3、F4 |
| 10 | H2 → Worker | H2 的 `ask_user`：「测试放 e2e 还是单测？」转成给 W 的消息。W 调 `answer_helper(H2, '单测，放 apps/web/test')`。 | 3.9 |
| 11 | H2 → Worker | H2 报告：分支 `…-h2`、`headSha`、3 个文件。W 调 `merge_helper(H2,'merge')`，干净并入。 | 3.3 |
| 12 | Worker | 处理 H1 的两条意见，跑测试，结束最后一轮。无运行中助手、无未投递报告。 | 3.7 |
| 13 | Server | 沿用现有 ship 流把 W 的分支送入 integration。任务终态。 | 现有 |
| 14 | Server → Coordinator | 合并后的单次唤醒：Worker 的汇报加结构化的助手摘要（Codex 复审 1 轮、Claude 测试 1 轮并入、无失败）。 | 1B 唤醒合并 |
| 15 | Coordinator → owner | 一句话转述：「深度模式开关已完成并合入。Codex 复审的两条意见已处理，测试由 Claude 补写并已并入。」不展开助手细节，owner 点任务行可看。 | 第 7 节 |
| 16 | Runner | 删除 H2 worktree 与分支；H1 无 worktree。 | 3.3 第 7 条 |

## 5. 边界情形与证明它的测试

测试只覆盖用户可见行为与已出过的根因（owner 偏好少而准）。「层」列：S=服务端集成测试，R=Runner 端到端（伪 runtime），W=web e2e，L=验证栈上用真实模型走真实界面。

| # | 情形 | 期望行为 | 测试（名称即行为） | 层 |
|---|---|---|---|---|
| E1 | 助手失败（进程退出、一轮失败） | `session` 标 `failed`，一份失败报告投递给父；父决定重试、换 harness 或自己做；不自动重试；Coordinator 不被唤醒；worktree 保留 | `助手进程退出后父收到失败报告且任务仍在运行` | R |
| E2 | 助手限流 | 助手行显示 `已限流` 与重置时间；报告 `rate_limited` 给父；父可等、换 profile 另派、或自己做；换到按量 key 须 owner 确认 | `助手限流后父收到重置时间且不会静默改用按量 key` | S |
| E3 | Runner 离线 | 父与助手同机，一起进入 `parked_offline`；回线后父按现有路径恢复；进程已死的助手标 `failed(runtime_exited)`，其最后一轮报告从记录流尾补出；不自动恢复助手，父可用 `resume` 再开 | `Runner 回线后父被恢复，死掉的助手显示为失败而非运行中` | R |
| E4 | server 重启 | 助手不被误判失败；`helper_report` 以 `(helperSessionId, turn)` 去重，重启后重复上送不二次投递、不二次唤醒 | `server 重启期间助手继续运行且报告只投递一次` | S |
| E5 | 父被停，助手在跑 | 先停全部助手再停父；迟到的报告落库标 `undelivered_parent_stopped`，不唤醒父；独立助手 worktree 保留到任务回收 | `停止任务后所有助手一并停止且任务页不再有运行中助手` | R、W |
| E6 | owner 单停一个助手 | 该助手停，父收到 `aborted` 报告，父与其他助手继续 | `停掉一个助手不影响任务和其余助手` | W |
| E7 | 助手想再派助手 | `call_helper` 对助手不存在；若借 harness 内置工具派，则是内置子智能体，只读展示；OAR `depth_limit` 兜底 | `助手无法派出第二层助手` | R |
| E8 | 超出 Runner 名额 | 助手进入 `queued` 并显示排队位置，名额空出后按 Worker 轮流启动；不拒绝；父停止则排队中的一并取消 | `超出名额的助手排队等待而不是被拒绝，父停止后排队的也消失` | S |
| E9 | 共享助手改了 Worker 文件 | 报告首行警告并列文件；`sharedWrite` 标记；文件不被回滚 | `共享助手改动文件时父收到警告且文件原样保留` | R |
| E10 | 独立助手合并冲突 | 默认中止并返回冲突文件；`resolveInPlace` 保留标记由父解决；Coordinator 与 Runner 不自动解决 | `独立助手与父改同一处时父看到冲突文件列表` | R |
| E11 | Worker 工作区有未提交改动时派独立助手 | 默认拒绝并提示先提交；`includeUncommitted` 用快照提交，Worker 的 index 不变 | `未提交改动不会丢也不会被助手看不到：拒绝或带快照二选一` | R |
| E12 | 助手 `ask_user` | 进父，不进 owner；父 `answer_helper` 后助手继续；父停则提问结束；owner 在助手页回复同样生效 | `助手的提问出现在父任务而不是 owner 的待办里` | S、W |
| E13 | 报告到达时父在 `warm_idle` 或已被回收 | 有运行中助手或未投递报告时父不回收；若已回收，`deliver` 前先 `resume` 父 | `助手报告能叫醒空闲的父` | R |
| E14 | 父限流停放，助手仍在跑 | 助手的报告存入 `helper_report` 排队，父恢复后按序投递 | `父限流恢复后收到停放期间的助手报告` | S |
| E15 | Worker 一轮结束但助手未完 | 任务不标终态，Coordinator 无唤醒；全部结束且报告投递完后才合并唤醒 | `助手未完成时 Coordinator 不会被提前唤醒` | S |
| E16 | 多个助手同时结束 | 一次 Coordinator 唤醒（沿用 1B），助手报告按到达序进父 | `三个助手同时结束只唤醒父一次` | S |
| E17 | 助手卡住（运行中的一轮长时间无任何记录） | `observeStalls` 触发；阈值按阶段区分，有工具调用打开时用较长值；Runner interrupt 并向父投递 `failed(stalled)`，带静默时长与卡住阶段；一次长时间构建（有输出或工具调用打开）不被误杀 | `真正卡住的助手被停掉并通知父，正在跑长构建的助手不被停` | R |
| E18 | 助手 harness 未安装或未登录 | `not_installed / needs_login` 类型拒绝；界面不出现这个 profile 的可选标记 | `未登录的 harness 在 list_helper_options 里标为不可用` | S |
| E19 | owner 归档或删除任务 | 级联：停助手、删 worktree 与分支、删助手 `session` 行与报告 | `删除任务会连带清掉助手与它们的分支` | S |
| E20 | 内置子智能体与助手同时存在 | 两个区分开显示；内置区只读；花费各自标注，内置未拆分时写明 | `Worker 页分开显示助手与内置子智能体` | W |
| E21 | 老任务（无助手） | 页面与列表与迁移前逐像素一致，无「助手」区 | `没有助手的任务页面不出现助手区` | W |
| E23 | 大任务含 30 个助手的需求 | Worker 一次派 30 个：全部接受，按 Runner 名额只起若干个，其余显示「排队中」；各 Worker 轮流出队，同机别的任务不被饿死；任务页与列表实时显示用量；若 Coordinator 已把需求拆成多个顶层任务则各自独立运行 | `一个任务派出 30 个助手时全部排队接受、同机其他任务照常推进` | S、R |
| E24 | 助手的 harness 是 ACP agent 或新增 OAR runtime | 与其他助手同一流程；ACP agent 若不能被 crew 起动，则在 `list_helper_options` 里标不可用并写明原因，不静默缺席 | `配置的 ACP agent 出现在助手可选项里，起不来的显示不可用及原因` | S |
| E25 | 失败的助手想「从某一步重试」 | 没有这个入口（OAR `fork` 已取消）：父只能 `resume` 同一会话或另派新助手 | `助手失败后界面只提供继续与另派，不出现从某一步重试` | W |
| E22 | 真实模型主路径 | Claude Worker 起 Codex 共享复审与 Claude 独立写测试，合并并 ship，Coordinator 一句话转述 | `场景 4 节在验证栈上经真实界面走通` | L |

## 6. 数据模型与迁移

### 6.1 变更（全部加法）

| 对象 | 变更 |
|---|---|
| `session` | `kind` 增加 `'helper'`（该列是 TS 类型约束，库内是 text）；加 `parentSessionId text null`（索引）、`rootSessionId text null`（所属任务的 Worker，便于汇总）、`workspaceMode text null`（`shared \| own`）、`helperBranch`、`helperBaseSha`、`helperHeadSha`、`sharedWrite bool default 0`、`profileId text null`。其余列照用：`runtime`、`machineId`（= 父的机器）、`status` 集合不变。 |
| `helper_report`（新） | `id, teamId, helperSessionId, parentSessionId, turn, outcome json, text, branch, headSha, createdAt, deliveredAt, undeliveredReason`；唯一键 `(helperSessionId, turn)`。这是 F6 的补救：OAR 的未读列表在内存里，服务端库才是权威。 |
| `agent_profile`（新） | `id, teamId, name, runtime, model, effort, accountId, notes, roles json, meteredApproved, createdAt`。 |
| 流 | 助手各有 `streams/<sessionId>.jsonl`。父的记录流里加一条宿主 task 记录（`task_started/updated/ended` 带 `childSessionId`，F5），网页据此画助手行。 |
| 协议 | `machine-wire` 增加 helper 申请、状态、报告的往返；schema 在 `packages/shared`。 |
| `status` | **不新增** `waiting_helpers`。「在等助手」由「存在运行中助手或未投递报告」派生，避免第二套状态机。**推断** |
| `todo` | 不改。助手不是 todo。 |

### 6.2 迁移现有任务

- 迁移为加列加表，旧行 `parentSessionId = NULL`、`kind` 不变，无需回填。**推断**（所有任务列表与 Worker 列表均以 `kind = 'worker'` 为条件，助手行不会混入；P1 退出条件含对全部 `kind` 消费方的清单核对）。
- 旧任务没有助手，网页不出现助手区（E21）。
- 部署次序：服务端先上（接受 `kind=helper`），Runner 后上，网页最后；旧 Runner 不会发 helper 往返，不受影响。协议版本窗口沿用 `runnersInProtocolWindow`。
- 同步更新 `docs/oar-vnext.md`：`create_subtask` 占位改为 `call_helper` 集合，并注明 1B 已删除 `task_dag`，该文档第 4、5 节的 DAG 仍是历史记录。

## 7. 界面

原型在复查页（`hierarchy-1212`），两屏：

1. **任务列表带子行**。父行不变：状态、标题、年龄。有助手时右侧加一枚「助手 2」计数；展开后缩进 1 级列出助手子行（runtime 与名称、`共享` 或 `独立` 标、状态、年龄），已结束的折叠为「已完成 3」。助手不单独成组：任务分组仍由父行决定（C10 规则：按需要你的程度分组），助手进入「需要你」只可能因按量闸，这时由父行带出。
2. **Worker 页的助手区**。取 Paseo 的 subagents track 做法：输入框上方一枚药丸「助手 2 · 内置 3」，点开是面板，分两区：「助手」（完整会话，可打开、可停、可对话）与「内置子智能体」（只读，来自 `agentPath`，标「只读」）。trace 中助手调用出现为 WorkTrace 卡片（C14）。助手页本身就是 Worker 页，标题栏加「属于：<父任务标题>」。
3. Coordinator 汇报里助手只占一个从句，细节靠 `inspect_task`（Coordinator 默认不读）。

**品牌图标**：任务列表里每个 Worker 行与助手行、Worker 页里每个助手，都在状态点旁显示其 harness 的品牌图标，来自 `@botiverse/oar/brands` 的 `runtimeBrandIcon(brand, theme)`（F17，随浅色/深色主题取值，离线，不另引图标库）。拿不到图标的 runtime（含部分 ACP agent）用 runtime 名首字的中性字形，不用彩色。图标是行首裸字形，不放在色块上（V14）。

文案进 `CONTEXT.md` 词表：`助手`（Helper，内部 `helper`）、`内置子智能体`（Native subagent，内部 `agentPath`）、`共享`、`独立`。T4：界面不写「因为」。

## 8. 分期（全部做完才算收口，没有「第一版」）

**开工时点**：主路径（board 行 s153）收口之后开工，是冻结后的第一个功能；P0 的探测脚本虽不碰产品代码，也排在 s153 之后。

依赖：P0 → P1 → P2 → {P3, P5} → P4 → P6。P4 先过原型确认（P2 规则：主界面改动先出可选原型，owner 点头后写）。

| 期 | 做什么 | 退出条件（全部满足才进下一期） |
|---|---|---|
| **P0 探测与契约** | 在 Runner 同款环境对 Cairn 当前支持的每个 OAR runtime（claude、codex、antigravity、devin、opencode、pi）逐个探测，并探测通用 ACP 适配器能否包成 OAR `Runtime` 放进 `runtimes` 注册表；另测各 runtime 的静默分布以校准停顿阈值，对每个：能否作为 `createSubagents` 的子 runtime（`spawnable`）、`env` 是否生效、`cwd` 是否被遵守、作为父时 `Session.deliver` 是否叫醒、`steer` 能力、是否有只读模式选项、`stopTask`、用量能否独立读出。产出探测矩阵。 | 矩阵写入 `docs/research/`，每格是真实调用的结果；每个有缺口的 runtime（含 ACP）在界面与 `list_helper_options` 里如何降级已写明（降级是显式不可用，不是静默退化）；探测脚本入库。 |
| **P1 数据与服务端** | 迁移（6.1）；`machine-wire` 往返；admission（深度、三档限额、金额闸）；`helper_report` 入库与幂等投递；父 `stop` 级联；唤醒合并加助手条件；`inspect_task` 增助手摘要；删除级联。 | E4、E5（服务端部分）、E8、E12（服务端部分）、E14、E15、E16、E18、E19、E23（服务端部分）绿；所有读 `session.kind` 的调用点逐个核对并列表附在 PR；迁移在现网 DB 副本上跑过无变化的旧任务查询结果。 |
| **P2 Runner** | 每个 Worker 会话挂一个 crew；助手 HostTools；独立助手的 worktree、快照、`merge_helper`、GC 钉住；共享区哈希检测；子流推送；`deliver` 唤醒；超时；级联停止；`OAR_SUBAGENT_DEPTH` 与不给工具的深度保证。 | E1、E3、E5（Runner 部分）、E7、E9、E10、E11、E13、E17、E23（Runner 部分）在伪 runtime 下绿；按机器规格折算的名额在 tw-dev 与 Mac mini 上各实测一次并定稿公式；用真实 claude 作父、codex 作助手在验证栈（tw-dev）上跑一次共享、一次独立，worktree 与分支按 3.3 回收。 |
| **P3 profile 与选择** | `agent_profile` 表与设置页；`list_helper_options`、`list_profiles`；`dispatch_task.profile`；账号 env 注入；`meteredApproved` 与 `needs_owner` 路径。 | E2、E18、E24 绿；Coordinator 能用 profile 选 Worker 的 harness，未传 profile 时行为与迁移前完全一致；金额闸在验证栈上经真实界面走过一次。 |
| **P5 指令** | Worker 的系统提示（何时用助手、共享只读、报告格式、先提交再派独立助手、不要把助手当 Coordinator）；Coordinator 提示（不管助手、不转述助手细节）；任务级 `helperPolicy: inherit \| none` 与 team 开关。 | 用 Iceman 等测试模型在验证栈走 3 个真实任务，Worker 的助手调用符合提示；Coordinator 对话里无助手噪声。 |
| **P4 网页** | 原型获 owner 确认后实现：任务列表子行、助手药丸与面板、内置子智能体区、助手页的「属于」栏、停止与对话入口、花费合计、词表。 | P3 规则下每个状态（空、加载、失败、离线、限流、长内容、待回答、390px、深色）有前后对比图（P7，复查页）；E6、E12（网页）、E20、E21、E25 绿；`pnpm exec biome check` 通过；C23（实时更新不抖动）与 C34（CLS=0）的现有 e2e 仍绿。 |
| **P6 收口** | 全部边界行在验证栈走真实界面；E22 用真实模型；上线；owner 自用；更新 `docs/oar-vnext.md` 并把本文状态改为已落地。 | E1–E25 每行均有一次通过记录；E22 的前后截图与请求响应在复查页；生产 health 的 SHA 与落地 SHA 一致；owner 用真实任务（含 Cairn 开发 Cairn）使用一周无回退；`create_subtask` 占位已从 `docs/oar-vnext.md` 删除。 |

## 9. OAR 白送的与 Cairn 要建的

| 能力 | OAR 白送 | Cairn 要建 |
|---|---|---|
| 起子会话，任意 runtime，`env` 注入 | `spawn`，`SpawnOptions.env` | Runner 托管 crew、账号与密钥的 env 组装 |
| 每轮一份报告，叫醒父 | `SubagentReport`、`formatReport`、`Session.deliver` | 报告落库、幂等、跨重启与离线投递（F6） |
| 跟进、转向、排队 | `send(followup\|steer\|queue)` | UI 入口与 owner 直连提示 |
| 深度与并发 | `maxDepth`、`maxRunning`、带类型拒绝 | 整机与任务级限额、服务端权威、不给工具的结构保证 |
| 助手当任务展示 | `onTask`、`tasks()`（带 `childSessionId`） | 把它们变成父流里的宿主记录与网页行 |
| 日志证据 | `logDir` 的 voyage 日志 | 并入 Cairn 记录泵与脱敏 |
| 内置子智能体归因 | `agentPath`、`AttributionTier` | 只读区、按 tier 降级的花费文案 |
| 单个原生任务停止 | `Session.stopTask`（部分 runtime） | 按能力显示按钮 |
| 恢复 | `SpawnOptions.resume` | 失败后由父决定是否 `resume` |
| — | — | worktree、分支、快照、合并、GC 钉住；共享区检测；金额闸；profile；级联停止顺序；任务唤醒门；`ask_user` 路由；花费汇总；全部界面 |

## 10. owner 决定（12-12，全部同意）

| # | 决定 | owner 12-12 的改动 |
|---|---|---|
| 1 | 合并 (b)(c) 为「助手」，以共享/独立为唯一差别；内置子智能体仅展示 | — |
| 2 | 共享助手一律约定只读，要改文件就用独立助手 | — |
| 3 | 限额 | 保留深度 1 与按机器规格定的每 Runner 并发；超出排队不拒绝；**删除**每任务 12 个与单轮 45 分钟；改用 OAR 停顿检测停掉卡住的助手并通知 Worker；实时显示花费；API key 助手须批准；大任务由 Coordinator 拆成跨机的多个顶层任务。因此也不再设「每 Worker 并发 3」，只剩 Runner 名额加轮流出队 |
| 4 | 助手永远与父同机，要别的机器就由 Coordinator 另派同级任务 | — |
| 5 | 助手的 `ask_user` 进父，不直通 owner | — |
| 6 | owner 可在助手页直接对话 | — |
| 7 | 按量 API key 的助手：profile 一次性批准，未批准的逐次确认 | — |
| 8 | `dispatch_task` 加 `profile`，并有 `list_profiles` | — |
| 9 | 以 `call_helper` 集合替换 `create_subtask`，`task_dag` 不复活 | — |
| 10 | 用词：「助手」「内置子智能体」「共享」「独立」 | — |
| 11（新） | 每个 Worker 行、助手行都显示 harness 品牌图标（OAR `/brands`） | owner 12-12 |
| 12（新） | 取消 OAR `fork`，全文不使用 | owner 12-12 |
| 13（新） | 实现排在主路径（board 行 s153）收口之后，是冻结后的第一个功能 | owner 12-12 |
| 14（新） | 助手的 harness 为 Cairn 支持的任意 runtime：OAR 全部加任意 ACP agent，ACP 另列跟踪 | owner 12-12 |
