import { fileURLToPath } from 'node:url';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type HostToolDefinition,
  type HostToolsBridge,
  type McpServer,
  startHostToolsBridge,
} from '@cairn/oar-runtime';
import {
  CAIRN_COORDINATOR_MCP_SERVER_NAME,
  CREATE_PROJECT_TOOL_DEF,
  MEMORY_TOOL_CATALOG,
  THINKING_LEVELS,
  TODO_MODES,
  TOOL_NAMES,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import type { Db } from '../../db/client.js';
import {
  connectorToolDefsForTeam,
  executeConnectorToolCall,
} from '../../integrations/connector-broker.js';
import { connectorSlugs } from '../../integrations/mcp-servers.js';
import { BUNDLED_FORM } from '../../system/bundle-form.js';
import {
  buildAgentSettingsControlPlaneTools,
  FORBIDDEN_COORDINATOR_TOOL_NAMES,
} from './agent-settings-control-plane.js';
import {
  buildCoordinatorCommunicationTools,
  COORDINATOR_COMMUNICATION_TOOL_NAMES,
} from './communication-tools.js';
import { coordinatorAttachmentTool } from './coordinator-attachment-tool.js';
import { TASK_LIST_MAX_LIMIT, TASK_LIST_SECTIONS } from './coordinator-task-list.js';
import { coordinatorCardTools } from './oar-coordinator-card-tools.js';
import {
  createCoordinatorDispatchRuntime,
  DISPATCH_SCOPE_TOOL_PROPERTIES,
  handleCompleteTask,
  handleDispatchTask,
  handleShipTask,
  handleSteerTask,
  handleStopTask,
} from './oar-coordinator-mcp-dispatch.js';
import {
  buildCoordinatorSkillResources,
  cairnDocsSearchTool,
  coordinatorActionTools,
  createCoordinatorQueryRuntime,
  findThreadTool,
  handleArchiveTodos,
  handleAskUser,
  handleAutomations,
  handleCreateProject,
  handleGetRuntimeInfo,
  handleInspectTask,
  handleListMachines,
  handleListModels,
  handleListTasks,
  handleMemorySearch,
  handleMemoryWrite,
  handleUpdateProject,
  handleUpdateTopModelNote,
  readThreadTool,
  searchHistoryTool,
} from './oar-coordinator-mcp-query.js';
import {
  type AutomationsHandler,
  type AutomationsInput,
  COORDINATOR_ASK_USER_INPUT_SCHEMA,
  type CoordinatorMcpDeps,
  type CoordinatorMcpToolEvent,
  type MemorySearchHandler,
  type MemorySearchInput,
  type MemoryWriteHandler,
  type MemoryWriteInput,
  TODO_ID_PARAM_DESCRIPTION,
} from './oar-coordinator-mcp-validation.js';
import { coordinatorWakeTools } from './oar-coordinator-mcp-wake-tools.js';
import { refuseRestrictedTurnTool, turnForcesOutboundApproval } from './report-turn.js';

export type {
  AutomationsHandler,
  AutomationsInput,
  CoordinatorMcpDeps,
  CoordinatorMcpToolEvent,
  MemorySearchHandler,
  MemorySearchInput,
  MemoryWriteHandler,
  MemoryWriteInput,
};
export { buildCoordinatorSkillResources };

// A release has no workspace packages on disk: build.mjs bundles the bridge next to dist/index.mjs. From source it is the
// package's own bin.
export function resolveCairnOarMcpBridgeScript(): string {
  return fileURLToPath(
    BUNDLED_FORM
      ? new URL('./cairn-oar-mcp-bridge.mjs', import.meta.url)
      : new URL(
          '../../../../../packages/oar-runtime/bin/cairn-oar-mcp-bridge.mjs',
          import.meta.url,
        ),
  );
}

export const COORDINATOR_CORE_TOOL_NAMES = [
  TOOL_NAMES.askUser,
  TOOL_NAMES.requestSecret,
  TOOL_NAMES.requestCode,
  TOOL_NAMES.dispatchTask,
  TOOL_NAMES.steerTask,
  TOOL_NAMES.shipTask,
  TOOL_NAMES.stopTask,
  TOOL_NAMES.inspectTask,
  TOOL_NAMES.listTasks,
  TOOL_NAMES.archiveTodos,
  TOOL_NAMES.listModels,
  TOOL_NAMES.updateTopModelNote,
  TOOL_NAMES.listMachines,
  TOOL_NAMES.getRuntimeInfo,
  TOOL_NAMES.createProject,
  TOOL_NAMES.updateProject,
  TOOL_NAMES.memorySearch,
  TOOL_NAMES.memoryWrite,
  TOOL_NAMES.automations,
  TOOL_NAMES.sendLater,
  TOOL_NAMES.subscribePr,
  TOOL_NAMES.watchUrl,
  TOOL_NAMES.attachment,
] as const;

export function coordinatorToolNames(_db: Db, _teamId: string): string[] {
  return [...COORDINATOR_CORE_TOOL_NAMES];
}

/**
 * Build the Coordinator core MCP tool definitions plus the machine tools reported by runners.
 */
const MERGE_REQUEST_QUOTE_DESCRIPTION =
  'Only when the owner asked in this turn to merge this task once it is done: those words, copied exactly (e.g. "做完直接合并"). The task keeps the request, and ship_task then merges without asking again.';

export function buildCoordinatorMcpTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
  const dispatchRuntime = createCoordinatorDispatchRuntime(deps);
  const queryRuntime = createCoordinatorQueryRuntime(deps, dispatchRuntime.dispatchDeps);

  const coreTools: HostToolDefinition[] = [
    {
      name: TOOL_NAMES.dispatchTask,
      description:
        'Delegate coding, prototyping, or verification asynchronously to a fresh isolated Worker; returns at once, so end your turn to wait for completion. Route each task (via list_tasks, includeArchived: true for archived): unarchived with a Worker session -> steer_task; never started -> dispatch_task with todoId (pass start: false to update Up next without starting); archived -> dispatch_task with sourceTodoId; bare dispatch_task is only for genuinely independent new deliverables (distinct title per task). Low runner memory saves/updates under Up next for recovery auto-start. Multi-project thread naming no project -> ask via ask_user. An @-named app (`[name](app:<slug>)`) reaches the Worker; use connector_<slug>__* yourself for read-only checks.',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description:
              'Concise specific task title (<=20 Chinese chars or <=6 English words, in the owner’s language) naming the concrete work—never a generic verb like "排查并修复" and never the owner’s raw message truncated. Omit only when continuing via todoId, sourceTodoId, or supersedesTodoId.',
          },
          briefing: {
            type: 'string',
            description:
              'Optional concise factual clues from chat, memory, or a recent related task not already in the owner’s message—such as known target file paths or confirmed coordinates to skip blind repo search (1–3 short lines max; never pre-diagnose code, never write a step-by-step plan, and never repeat generic coding rules).',
          },
          prompt: {
            type: 'string',
            description:
              'Task goal (ONLY used outside a substantive user chat turn, e.g. automation wake). During a user chat turn, ALWAYS omit prompt — the server forwards the owner’s verbatim message and attachments directly with a quote marker. When continuing, retrying, or splitting an existing task, pass sourceTodoId, supersedesTodoId, or todoId instead of rewriting the original requirement.',
          },
          scopeQuote: {
            type: 'string',
            description:
              'Optional exact substring copied verbatim from the current owner message to scope THIS dispatch to that part only, when one owner message asks for multiple independent deliverables. Server rejects non-verbatim text; not valid on wake/automation turns.',
          },
          projectId: {
            type: 'string',
            description:
              'Optional Project ID or name (e.g. "release-notes", "cairn"). When the user names a project, pass its name or ID directly; `[name](project:<id>)` carries the ID.',
          },
          machineId: {
            type: 'string',
            description:
              'Optional Runner machine ID or name (e.g. "office-linux"). `[name](machine:<id>)` carries the ID. Omit to use the default online Runner.',
          },
          model: {
            type: 'string',
            description:
              'Optional model override (`provider/modelId`) when the owner names a model in chat, Memory, or Project Instructions; call `list_models` first if unsure of the exact model ID, or omit to use the 1st available model in 常用模型. A model the owner named with @, `[name](model:<provider/modelId>)`, always wins; when several are named, dispatch once per model.',
          },
          effort: {
            type: 'string',
            enum: [...THINKING_LEVELS],
            description:
              'Optional reasoning effort / thinking level override (alias of `thinkingLevel`). Omit to preserve the selected model’s favorite default thinking level.',
          },
          thinkingLevel: {
            type: 'string',
            enum: [...THINKING_LEVELS],
            description:
              'Optional thinking level override (alias of `effort`). Omit to preserve the selected model’s favorite default thinking level.',
          },
          accountId: {
            type: 'string',
            description:
              'Optional runner account ID to pin this task to (for multi-account isolation under the same provider). Omit to use the runner active account.',
          },
          mode: {
            type: 'string',
            enum: [...TODO_MODES],
            description:
              'Optional task execution mode: "lookup" for read-only investigation/Q&A (no merge card), "plan" for design/planning, or "execute" (default) for implementation.',
          },
          helperPolicy: {
            type: 'string',
            enum: ['inherit', 'none'],
            description:
              'Optional task-level helper policy: omit (defaults to inherit, Worker inspects the code and decides based on task difficulty) for normal tasks; set to "none" ONLY for obviously trivial 1-step micro-tasks (typo, 1-line copy tweak, simple Q&A/lookup).',
          },
          todoId: {
            type: 'string',
            description:
              'Existing unarchived todo ID to start or update in place; reuses that todo row and inherits its requirement, briefing, decisions, attachments, projectId and machine/model unless overridden. Mutually exclusive with sourceTodoId.',
          },
          sourceTodoId: {
            type: 'string',
            description:
              'Prior todo ID (finished or archived) that this new linked task hands off from or continues; the new todo inherits its requirement, briefing, decisions, attachments and project. Mutually exclusive with todoId.',
          },
          supersedesTodoId: {
            type: 'string',
            description:
              'Optional prior failed or stopped todo ID that this new dispatch retries, hands off from, and supersedes. The server automatically inherits that task’s full original requirement, prior briefing, owner decisions, attachments, and project — never re-type them in briefing.',
          },
          start: {
            type: 'boolean',
            description:
              'Default true. Pass false to save a new task or append to an unstarted todoId under Up next without starting a Worker (e.g. "先记下来，先别开始"). Start later with dispatch_task and its todoId.',
          },
          ownerMessageIds: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional owner message IDs from this conversation whose verbatim words and attachments should be included in the task alongside any current-turn owner message.',
          },
          ...DISPATCH_SCOPE_TOOL_PROPERTIES,
          mergeRequestQuote: { type: 'string', description: MERGE_REQUEST_QUOTE_DESCRIPTION },
          clientMessageId: { type: 'string' },
        },
        required: [],
        additionalProperties: false,
      },
      invoke: (args) => handleDispatchTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.steerTask,
      description:
        'Steer an in-flight OAR Worker (mid-run adjustments or added constraints, pre-landing verification rework on a just-finished task, or continue a task the owner explicitly named): unarchived tasks with a session (running, done, failed, stopped, needs_input, or waiting_merge) resume in place via followup_resume; unstarted Up next tasks (todoId) append the note and ownerMessageIds in place without starting a Worker. Never steer unrelated work into an in-flight task or archived tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          text: {
            type: 'string',
            description:
              'Coordinator note or factual clues for the Worker. When the owner sent message(s) in this turn (or via ownerMessageIds), the server forwards the owner’s words verbatim and labels this text separately as the Coordinator’s note. When forwarding owner attachments/screenshots from this conversation, include their `attachment:...` token(s) so the Worker can read them.',
          },
          ownerMessageIds: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional owner message IDs from this conversation whose verbatim words should be forwarded to the Worker alongside your note. Omit during a normal chat turn to forward the current turn’s owner message(s) automatically.',
          },
          mode: {
            type: 'string',
            enum: [...TODO_MODES],
            description:
              'Optional mode update when steering an unarchived task (e.g. mode: "execute" promotes lookup -> execute or plan -> execute in place).',
          },
          mergeRequestQuote: { type: 'string', description: MERGE_REQUEST_QUOTE_DESCRIPTION },
          clientMessageId: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      invoke: (args) => handleSteerTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.shipTask,
      description:
        'Merge/ship a finished project task Worker session into its target branch (atomic local merge into baseBranch for local repos, or push/PR for GitHub repos). It merges at once when ownerQuote matches the owner in this turn, or when the merge request recorded on the task still stands; otherwise it shows the owner the merge card.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          headSha: {
            type: 'string',
            description:
              'Optional 40-char commit SHA to bind landing authorization to; rejects with head-moved and issues a fresh confirmation card if the task branch moved.',
          },
          ownerQuote: {
            type: 'string',
            description:
              'The owner\'s own words from this turn that ask for this merge, copied exactly (e.g. "合并 #12"). Leave it out when the owner did not ask in this turn.',
          },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleShipTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.stopTask,
      description:
        'Stop/cancel a running OAR Worker session cleanly. Stop only the specific task requested (never sibling tasks), and if a task is already finished do not re-dispatch it. To close an already-finished task waiting for merge confirmation without merging, call archive_tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          reason: { type: 'string' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleStopTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.completeTask,
      description:
        'Mark a task done after verifying there are no unmerged changes, no open ask_user or approval cards, and (for plan-mode tasks) a verified ownerQuote from the current turn.',
      inputSchema: {
        type: 'object',
        properties: {
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          summary: { type: 'string' },
          ownerQuote: { type: 'string' },
        },
        required: ['todoId', 'summary'],
        additionalProperties: false,
      },
      invoke: (args) => handleCompleteTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.inspectTask,
      description:
        'Read-only inspection of an OAR Worker status, stream tail, and trace metadata. With a todoId for a task that was never dispatched, it returns the recorded request instead.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          limit: { type: 'number' },
          afterSeq: { type: 'number' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleInspectTask(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.listTasks,
      description:
        'Read-only list of team tasks (todoId, sessionId, link [title](todo:<id>) for citations, status group, model, accountId, machine online state, archived flag, last activity, newest first) plus online computers, totalCount, and explicit window metadata; call before machine_* tools, when the owner refers to a task, or before dispatching. By default returns non-archived open tasks plus non-archived tasks resolved in the last 24 hours (window + omittedOlderResolved + totalCount are always reported so totals are never misstated); sinceHours overrides the 24h cutoff; includeArchived: true includes archived tasks (archived: true) and lifts that cutoff; non-empty query searches non-archived resolved tasks of any age. Logs: inspect_task.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'array',
            items: { type: 'string', enum: [...TASK_LIST_SECTIONS] },
            description:
              'Status groups to include: working (queued or running), needs_input (waiting for the owner), failed, up_next (recorded, not started), resolved (done, stopped or closed).',
          },
          query: {
            type: 'string',
            description: 'Words from the task title or request, in any language.',
          },
          sinceHours: {
            type: 'number',
            description: 'Only tasks with activity in the last N hours.',
          },
          projectId: { type: 'string' },
          limit: {
            type: 'number',
            description: `Maximum tasks to return (default 10, at most ${TASK_LIST_MAX_LIMIT}).`,
          },
          cursor: {
            type: 'string',
            description: 'The nextCursor value from the previous call, to read the next page.',
          },
          includeArchived: {
            type: 'boolean',
            description:
              'Default false. Set true to include archived tasks (each with archived: true).',
          },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleListTasks(deps, args),
    },
    {
      name: TOOL_NAMES.archiveTodos,
      description:
        'Archive todos: stop their active OAR worker sessions, pause their schedules, and move them out of active task lists. With `restore: true`, bring archived todos back instead.',
      inputSchema: {
        type: 'object',
        properties: {
          todoIds: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
          },
          supersededBy: { type: 'string' },
          close: {
            type: 'boolean',
            description: 'Also transition the task phase to closed while archiving.',
          },
          restore: {
            type: 'boolean',
            description: 'Bring the archived todos back into the active task lists.',
          },
        },
        required: ['todoIds'],
        additionalProperties: false,
      },
      invoke: (args) => handleArchiveTodos(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.listModels,
      description:
        'Read-only live model catalog across all configured providers, online runners, and OAR harnesses. Call this before passing a custom `model` to `dispatch_task` to get exact valid `provider/modelId` strings instead of guessing.',
      inputSchema: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            description:
              'Optional provider or runtime filter (e.g. "devin", "claude-code", "codex", "codebuddy", "antigravity").',
          },
          machineId: {
            type: 'string',
            description: 'Optional runner machine ID or name to filter machine-local catalogs.',
          },
          runnableOnly: {
            type: 'boolean',
            description: 'If true, only include sources currently runnable on an online runner.',
          },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleListModels(deps, args),
    },
    {
      name: TOOL_NAMES.updateTopModelNote,
      description:
        'Update ONLY the concise roleNote of an existing favorite model in Team Top Models. Cannot add, remove, or reorder favorites, and never overwrites a manually edited roleNote.',
      inputSchema: {
        type: 'object',
        properties: {
          model: {
            type: 'string',
            description: 'Existing favorite model reference as "provider/modelId".',
          },
          provider: {
            type: 'string',
            description: 'Optional provider ID when not passing model as "provider/modelId".',
          },
          modelId: {
            type: 'string',
            description: 'Optional model ID when not passing model as "provider/modelId".',
          },
          roleNote: {
            type: 'string',
            description: 'Concise note describing when to pick this favorite model.',
          },
        },
        required: ['roleNote'],
        additionalProperties: false,
      },
      invoke: (args) => handleUpdateTopModelNote(deps, args),
    },
    {
      name: TOOL_NAMES.listMachines,
      description:
        'Read-only live health and routing metadata across enrolled execution machines (online status, auto-dispatch toggle, available memory/disk, cached projects, role notes, and tags).',
      inputSchema: {
        type: 'object',
        properties: {
          onlineOnly: {
            type: 'boolean',
            description: 'If true, only include online execution machines.',
          },
          tag: {
            type: 'string',
            description: 'Optional case-insensitive machine tag filter (e.g. "macos", "gpu").',
          },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleListMachines(deps, args),
    },
    {
      name: TOOL_NAMES.getRuntimeInfo,
      description:
        'Read-only sanitized runtime identity for the active Coordinator harness (harness, vendor, execution machine, and active account label without secrets or tokens).',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      invoke: () => handleGetRuntimeInfo(deps),
    },
    {
      name: TOOL_NAMES.createProject,
      description: CREATE_PROJECT_TOOL_DEF.description,
      inputSchema: CREATE_PROJECT_TOOL_DEF.parameters,
      invoke: (args) => handleCreateProject(deps, args),
    },
    {
      name: TOOL_NAMES.updateProject,
      description:
        'Update regular project settings (name, description, instructions, shipInstruction, baseBranch, maxConcurrent, group, icon, color). Restricted or high-risk settings (repoKind, githubRepo, localPath, localMachineId, repositories, landingMode, evidenceStore, modelOverrides) are refused and return a direct link button to Project Settings.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description:
              'Optional project ID or exact name; defaults to the current conversation project.',
          },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          instructions: { type: ['string', 'null'] },
          shipInstruction: { type: ['string', 'null'] },
          baseBranch: { type: ['string', 'null'] },
          maxConcurrent: { type: ['number', 'null'] },
          group: { type: ['string', 'null'] },
          icon: { type: ['string', 'null'] },
          color: { type: ['string', 'null'] },
          repoKind: { type: 'string' },
          githubRepo: { type: 'string' },
          localPath: { type: 'string' },
          localMachineId: { type: ['string', 'null'] },
          repositories: { type: 'array' },
          landingMode: { type: 'string' },
          evidenceStore: { type: 'object' },
          modelOverrides: { type: 'object' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleUpdateProject(deps, args),
    },
    {
      name: MEMORY_TOOL_CATALOG.memorySearch.name,
      description: MEMORY_TOOL_CATALOG.memorySearch.description,
      inputSchema: MEMORY_TOOL_CATALOG.memorySearch.inputSchema,
      invoke: (args) => handleMemorySearch(deps, queryRuntime, args),
    },
    {
      name: MEMORY_TOOL_CATALOG.memoryWrite.name,
      description: MEMORY_TOOL_CATALOG.memoryWrite.description,
      inputSchema: MEMORY_TOOL_CATALOG.memoryWrite.inputSchema,
      invoke: (args) => handleMemoryWrite(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.automations,
      description:
        'List, create, update, pause, resume, or delete team schedules and automations (cron, one-time runAt, or event triggers).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
          },
          id: { type: 'string' },
          name: { type: 'string' },
          cron: { type: 'string' },
          prompt: { type: 'string' },
          topic: { type: 'string' },
          runAt: { type: 'number' },
          precheck: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      invoke: (args) => handleAutomations(deps, queryRuntime, args),
    },
    coordinatorAttachmentTool(deps),
    {
      name: TOOL_NAMES.askUser,
      description:
        'Ask the owner structured questions; rendered as a Needs You card above the composer. Keep question text concise plain/inline prose only—never embed ![...](attachment:...) tokens, images, or HTML prototypes inside ask_user (delegate HTML prototypes to a worker via dispatch_task so Cairn renders them inline above the card). To ask whether a finished task may be merged, pass its workerSessionId as mergeSessionId with one question and empty options: Cairn writes the options, shows the exact version, and starts the merge itself when the owner confirms, so never call ship_task after that answer.',
      inputSchema: COORDINATOR_ASK_USER_INPUT_SCHEMA,
      invoke: (args) => handleAskUser(deps, queryRuntime, args),
    },
    ...coordinatorCardTools(deps),
  ];

  const connectorTools: HostToolDefinition[] = [];
  if (deps.connectorBroker !== undefined) {
    const broker = deps.connectorBroker;
    const connectorDefs = connectorToolDefsForTeam(deps.db, deps.teamId, { readOnlyOnly: true });
    for (const def of connectorDefs) {
      const rawParams = def.parameters;
      const inputSchema = (
        rawParams !== null &&
        rawParams !== undefined &&
        typeof rawParams === 'object' &&
        !Array.isArray(rawParams)
          ? rawParams
          : { type: 'object', properties: {} }
      ) as HostToolDefinition['inputSchema'];
      connectorTools.push({
        name: def.name,
        description: def.description,
        inputSchema,
        alwaysLoad: false,
        invoke: (args) => {
          const prompt = deps.turnPrompt?.() ?? null;
          const untrustedTurn = prompt !== null && turnForcesOutboundApproval(deps.db, prompt);
          return executeConnectorToolCall(
            broker.deps,
            {
              teamId: deps.teamId,
              threadId: deps.threadId ?? deps.sessionId,
              scopeProjectId: deps.projectId ?? null,
              untrustedTurn,
              mcpGrant: broker.mcpGrant ?? connectorSlugs(deps.db, deps.teamId),
              ...(broker.assertTurnClaim !== undefined
                ? { assertTurnClaim: broker.assertTurnClaim }
                : {}),
            },
            def.name,
            args,
          );
        },
      });
    }
  }

  const guardTool = (tool: HostToolDefinition): HostToolDefinition => ({
    ...tool,
    invoke: async (args) => {
      const prompt = deps.turnPrompt?.() ?? null;
      if (prompt !== null) {
        refuseRestrictedTurnTool(deps.db, prompt, tool.name, args);
      }
      const onMcpToolCall = deps.onMcpToolCall;
      if (onMcpToolCall === undefined) {
        return tool.invoke(args);
      }
      try {
        const result = await tool.invoke(args);
        onMcpToolCall({ name: tool.name, arguments: args, result, isError: false });
        return result;
      } catch (err) {
        onMcpToolCall({
          name: tool.name,
          arguments: args,
          result: err instanceof Error ? err.message : String(err),
          isError: true,
        });
        throw err;
      }
    },
  });

  const builtInTools = [
    ...coreTools,
    ...coordinatorActionTools(deps),
    ...coordinatorWakeTools(deps),
    searchHistoryTool(deps),
    cairnDocsSearchTool(),
    findThreadTool(deps),
    readThreadTool(deps),
    ...buildCoordinatorCommunicationTools(deps),
    ...buildAgentSettingsControlPlaneTools(deps),
  ].map((tool) => {
    const cleanDesc = tool.description?.replace(
      'Quiet automation results end with exactly <noop/>.',
      'For quiet automation checks with nothing worth telling the owner, close with no_action_needed.',
    );
    return {
      ...tool,
      ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
      alwaysLoad: true,
    };
  });
  const requiredNames = new Set<string>([
    ...COORDINATOR_CORE_TOOL_NAMES,
    ...COORDINATOR_COMMUNICATION_TOOL_NAMES,
  ]);
  const seenNames = new Set<string>();
  const combinedTools: HostToolDefinition[] = [];
  for (const tool of builtInTools) {
    if (FORBIDDEN_COORDINATOR_TOOL_NAMES.has(tool.name) && !requiredNames.has(tool.name)) continue;
    if (seenNames.has(tool.name)) continue;
    seenNames.add(tool.name);
    combinedTools.push(tool);
  }
  for (const tool of connectorTools) {
    if (FORBIDDEN_COORDINATOR_TOOL_NAMES.has(tool.name)) continue;
    if (seenNames.has(tool.name)) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(tool.name)) continue;
    seenNames.add(tool.name);
    combinedTools.push(tool);
  }
  return combinedTools
    .map((tool) =>
      tool.name === 'dispatch_task'
        ? {
            ...tool,
            invoke: (args: Record<string, unknown>) =>
              dispatchRuntime.dispatchOncePerTurn(args, () => tool.invoke(args)),
          }
        : tool,
    )
    .map(guardTool);
}

export interface CoordinatorMcpMount {
  readonly bridge: HostToolsBridge;
  readonly mcpServers: McpServer[];
  readonly tools: readonly HostToolDefinition[];
  refreshTools(): Promise<readonly HostToolDefinition[]>;
  close(): Promise<void>;
}

/**
 * Start the `0600` Unix socket HostTools bridge via `@cairn/oar-runtime` and build
 * the credential-free `cairn-oar-mcp-bridge` MCP server list for the Coordinator session.
 */
const COORDINATOR_TOOLS_REFRESH_ACK_MS = 1_500;

function assertRequiredCoordinatorTools(tools: readonly HostToolDefinition[]): void {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const name of [...COORDINATOR_CORE_TOOL_NAMES, ...COORDINATOR_COMMUNICATION_TOOL_NAMES]) {
    const tool = byName.get(name);
    if (tool === undefined || tool.alwaysLoad !== true) {
      throw new Error(`coordinator MCP tool set is missing required tool: ${name}`);
    }
  }
}

export async function mountCoordinatorMcpServers(
  deps: CoordinatorMcpDeps & {
    readonly socketDirectory: string;
    readonly serverName?: string;
    readonly runnerCommand?: string;
    readonly runnerArgs?: readonly string[];
    readonly refreshAckTimeoutMs?: number;
  },
): Promise<CoordinatorMcpMount> {
  const initialTools = buildCoordinatorMcpTools(deps);
  assertRequiredCoordinatorTools(initialTools);
  const tools = initialTools;
  const serverName = deps.serverName ?? CAIRN_COORDINATOR_MCP_SERVER_NAME;
  const bridge = await startHostToolsBridge({
    directory: deps.socketDirectory,
    sessionId: deps.sessionId,
    tools,
    serverName,
    toolEconomy: { maxDirectTools: 24 },
    resources: () => buildCoordinatorSkillResources(deps.skillsDir),
  });

  try {
    const externalServers = buildCredentialFreeMcpServers(deps.externalMcpServers ?? []);
    const bridgeScript = resolveCairnOarMcpBridgeScript();
    const bridgeEntry = buildHostToolsBridgeMcpServer({
      runnerCommand: deps.runnerCommand ?? nodeExecPath(),
      runnerArgs: deps.runnerArgs ?? [bridgeScript, 'mcp-bridge'],
      socketPath: bridge.socketPath,
      name: serverName,
    });

    let refreshQueue: Promise<unknown> = Promise.resolve();
    const refreshAckTimeoutMs = deps.refreshAckTimeoutMs ?? COORDINATOR_TOOLS_REFRESH_ACK_MS;
    return {
      bridge,
      get tools() {
        return bridge.tools;
      },
      mcpServers: [bridgeEntry, ...externalServers],
      refreshTools() {
        const run = refreshQueue.then(async () => {
          const nextTools = buildCoordinatorMcpTools(deps);
          assertRequiredCoordinatorTools(nextTools);
          await bridge.setTools(nextTools, { waitForToolsListMs: refreshAckTimeoutMs });
          return bridge.tools;
        });
        refreshQueue = run.catch(() => {});
        return run;
      },
      close: () => bridge.close(),
    };
  } catch (error) {
    await bridge.close().catch(() => {});
    throw error;
  }
}
