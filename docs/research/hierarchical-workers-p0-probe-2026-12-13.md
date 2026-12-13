# Hierarchical Workers P0 探测与契约实测报告（2026-12-13）

本报告对应 `docs/design/hierarchical-workers-2026-12-12.md` §8 的 **P0 探测与契约**，在 `tw-dev`（Linux x64, Node `v24.22.3`, `@botiverse/oar@0.145.0`）上由 `scripts/ops/probe-helper-runtimes.mjs` 实测产出，记录全部 15 个内置 OAR runtime 与 Cairn 通用 ACP 包装层的真实能力矩阵、退化规则与 `createSubagents` 契约。

## 1. 全量 15 个内置 OAR Runtime 实测矩阵（`tw-dev`）

| Runtime | 执行方式 | 安装状态 (`tw-dev`) | 版本 | 登录态 (`authStatus`) | `env` | `mcpServers` | `disallowedTools` | `nativePermissions` | `steer` | `stopTask` | `images` | `listModels` | `accountUsage` | 实测结论（作为助手） |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `claude` | process | `available` (executable) | `2.1.346` | `logged_out` | ✅ | ✅ (`stdio`,`http`) | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ | ✅ | 完整支持（需登录）；只读靠提示+`disallowedTools`+共享区哈希 |
| `codex` | process | `available` (executable) | `0.177.3` | `logged_in` (plan) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 完整支持；唯一原生支持 `nativePermissions`（但拒绝 `userConfiguration`） |
| `antigravity` | process | `available` (executable) | `1.5.30` | `logged_in` | ✅ | ✅（拒 `mcpServerCredentials`） | ❌ | ❌ | ✅ | ❌ | 未声明 | ✅ | ✅ | 可作助手；MCP 须无凭据；不支持 `disallowedTools`/`stopTask` |
| `devin` | process | `available` (executable) | `3000.17.16` | `logged_in` | ✅ | ✅（拒 `mcpServerCredentials`） | ❌ | ❌ | 未声明 | ❌ | 未声明 | ✅ | ❌ | 可作助手；拒绝 `appendSystemPrompt`/`systemPrompt`，任务说明须通过首个 prompt 传入 |
| `opencode` | process | `available` (executable) | `v2.4.1` | `unsupported` | ✅ | ✅ | ❌ | ❌ | 未声明 | ❌ | 未声明 | ✅ | ❌ | 可作助手；无 `authStatus`（依赖 provider key/OAuth）；不支持 `disallowedTools`/`stopTask` |
| `pi` | in_process | `available` (bundled) | bundled | `unsupported` | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ✅ | ❌ | 可作助手（建议经 `resolveDefaultPiRuntime()` 子进程隔离）；不支持 `stopTask` |
| `cursor` | in_process | `available` (bundled) | bundled | `unknown` | ❌ | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ✅ | ❌ | **需 `createCursorRuntime({})` 初始化**；拒绝 `env`/`systemPrompt`/`appendSystemPrompt`（无法通过 `env` 隔离账号目录或注入 `OAR_SUBAGENT_DEPTH`） |
| `qoder` | process | `available` (executable) | `1.1.107` | `logged_out` | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ | ❌ | ✅ | ❌ | 完整支持（需登录）；无图片输入 |
| `bottega` | process | `available` (bundled) | bundled | `unsupported` | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ✅ | ❌ | **拒绝 `mcpServers`**：无法挂载 HostTools，仅适合无 HostTools 的纯对话/代码助手或标为 `mcp_unsupported` |
| `kimi` | process | `not_found` | – | – | – | – | – | – | – | – | – | ✅ | ✅ | 本机未安装，`list_helper_options` 标 `not_installed` |
| `grok` | process | `not_found` | – | – | – | – | – | – | – | – | – | ✅ | ✅ | 本机未安装，`list_helper_options` 标 `not_installed` |
| `qwen` | process | `not_found` | – | – | – | – | – | – | – | – | – | ✅ | ❌ | 本机未安装，`list_helper_options` 标 `not_installed` |
| `codebuddy` | process | `not_found` | – | – | – | – | – | – | – | – | – | ✅ | ❌ | 本机未安装，`list_helper_options` 标 `not_installed` |
| `factory` | process | `not_found` | – | – | – | – | – | – | – | – | – | ✅ | ✅ | 本机未安装，`list_helper_options` 标 `not_installed` |
| `dsh` | process | `not_found` | – | – | – | – | – | – | – | – | – | ✅ | ❌ | 本机未安装，`list_helper_options` 标 `not_installed` |

> **关键发现 1（Cursor 构造陷阱与子进程模式）**：`@botiverse/oar@0.145.0` 的 `createCursorRuntime()` 无参调用会抛 `TypeError: Cannot read properties of undefined (reading 'execution')`。默认 `in_process` 模式拒绝 `SessionOptions.env`，而显式传入 `{ execution: 'subprocess', sdkModule: '@cursor/sdk' }` 时可走独立子进程并支持 `SessionOptions.env` 隔离。

> **关键发现 2（`createSubagents` 接口实测）**：`@botiverse/oar/agents` 的 `createSubagents({ runtimes })` 返回对象暴露方法为 `spawn`, `get`, `list`, `wait`, `next`, `unread`, `onTask`, `tasks`, `onReport`, `close`（没有 `spawnable()` 方法；可用性检查应直接复用各 `Runtime.installation()` + `authStatus()` + `sessionCapabilities(inst)`）。

## 2. Cairn 通用 ACP 适配器包装为 OAR `Runtime` 实测

- **实测结果**：通过 `defineRuntime({ id: 'acp', installation, session, refusedSessionOptions })` 包装的自定义 `Runtime` 对象**被 `createSubagents({ runtimes: [acpRuntime] })` 正常接收**，可参与 `spawn` / `onReport` / `close` 生命周期。
- **能力退化约束**：
  - `apps/daemon/src/runtime/acp/adapter.ts` 的 `AcpSessionRuntime` 仅实现 `prompt` / `abort` / `dispose`（无原生 `steer`、无 `stopTask`、无 `nativePermissions`、无 `mcpServers` 注入、无 OAR `usage()` 折叠）。
  - 因此 ACP 助手在包装层声明 `refusedSessionOptions: { nativePermissions, mcpServers, disallowedTools, env }`，并在 `send_helper(mode='steer')` 时自动退化为 `queue`（下一轮投递）。
  - 若某台机器的 `acp.json` 中某 agent 探测为 `unavailable`，`list_helper_options` 显式列出该 agent 并附带 `status: 'unavailable'` 与真实报错原因，不静默隐藏。

## 3. 权限档位、约定只读与静默超时退化规则（给 `list_helper_options` 与 UI）

1. **权限不外扩（Mode Ceiling）**：
   - 仅 `codex` 原生支持 `nativePermissions`；其余 8 个本机可用 OAR runtime 与 ACP 均在 `refusedSessionOptions` 中声明拒绝 `nativePermissions`。
   - **契约**：当 Worker 处于受限权限模式时，`call_helper` 对不支持 `nativePermissions` 的 runtime 返回带类型的拒绝（`code: 'permission_ceiling_unsupported'`），绝不静默放宽为 YOLO 模式。
2. **共享工作区约定只读（Shared Workspace）**：
   - `claude`, `codex`, `pi`, `cursor`, `qoder` 支持 `disallowedTools`（可在共享助手中禁用写文件/写命令工具作为第二层防护）；`antigravity`, `devin`, `opencode`, `bottega`, `acp` 不支持 `disallowedTools`。
   - 所有 runtime 的共享助手统一执行 **前后 `git status --porcelain` + diff 哈希校验**；若发生写入，报告首行追加 `共享区被修改：<文件>` 且 `session.sharedWrite = true`，绝不自动回滚。
3. **环境变量与深度保护**：
   - `cursor` 拒绝 `SessionOptions.env`，因此无法经 `env` 注入 `OAR_SUBAGENT_DEPTH=1` 或隔离账号目录；深度 1 的主防护仍是 **不向助手会话暴露 `call_helper / merge_helper` 工具**，且 `cursor` 在多账号隔离场景下由 `list_helper_options` 标明 `env_isolation_unsupported`。
4. **HostTools 挂载**：
   - `antigravity`、`devin` 拒绝 `mcpServerCredentials`（含非空 `env`/`headers` 的 MCP server），因此助手 HostTools 桥接必须沿用无凭据配置（`buildCredentialFreeMcpServers`）或走无 header 的本地桥接。
   - `bottega` 拒绝 `mcpServers`，无法提供 HostTools（`ask_user` 等），在 `list_helper_options` 中标 `mcp_unsupported`。
5. **`observeStalls` 静默阈值（初始基线，P2 真实负载复核）**：
   - 模型等待 / 思考 / 输出阶段：`10 分钟`（`600_000 ms`）。
   - 存在打开的工具调用（如长耗时编译/测试）阶段：`30 分钟`（`1_800_000 ms`）。
   - 触发后 Runner 先 `interrupt`，再向父 Worker 投递 `failed(stalled)` 报告，携带 `silentForMs`、`lastRecordKind` 与阶段名。

## 4. 复现命令

```bash
node scripts/ops/probe-helper-runtimes.mjs --out /tmp/s158-p0-probe.json
```
