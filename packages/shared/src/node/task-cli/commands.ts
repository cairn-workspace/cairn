import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { THINKING_LEVELS } from '../../models/thinking-levels.js';
import { conversationStreamPath, createCairnApiClient } from '../../protocol/client-api/index.js';
import { isSettledTodoPhase, isTerminalTodoPhase, isWaitingPhase } from '../../protocol/phase.js';
import { executeApiSubcommand } from './api-command.js';
import {
  flagBool,
  flagStr,
  parsePositiveInt,
  type TaskCliSubcommand,
  taskCliUsage,
} from './args.js';
import { executeChatSubcommand, findCoordinatorThreadId } from './chat-commands.js';
import { streamTaskSse, type TaskCliClientOptions, taskApiTransport } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import { executeInspectSubcommand } from './inspect-commands.js';
import { executeLifecycleSubcommand } from './lifecycle-commands.js';
import { executeMemorySubcommand } from './memory-commands.js';
import { executeQuestionsSubcommand } from './questions-commands.js';
import {
  buildSchemaPromptInstruction,
  type JsonSchemaObject,
  parseOutputSchema,
  validateAgainstSchema,
} from './schema.js';
import {
  contentToText,
  conversationIdOf,
  formatMessageLine,
  type MessageSummary,
  type MessagesResponse,
  type ProjectSummary,
  readStreamText,
  requireTaskId,
  resolveDefaultTeamId,
  type TaskCliIo,
  type TodoSummary,
} from './shared-types.js';
import type { ResolvedTaskTarget } from './target.js';

export type { TaskCliIo };

const DEFAULT_POLL_MS = 250;
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;
const VALID_EFFORTS = new Set<string>(THINKING_LEVELS);
const VALID_HELPER_POLICIES = new Set(['inherit', 'none']);

function lastAssistantOutput(messages: readonly MessageSummary[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'assistant') {
      const text = contentToText(msg.content).trim();
      if (text.length > 0) return text;
    }
  }
  return '';
}

function deriveTitle(prompt: string, explicitTitle?: string): string {
  if (explicitTitle !== undefined && explicitTitle.trim().length > 0) {
    return explicitTitle.trim().slice(0, 200);
  }
  const firstLine = prompt.trim().split('\n', 1)[0]?.trim() ?? 'CLI task';
  return (firstLine.length > 0 ? firstLine : 'CLI task').slice(0, 120);
}

async function resolveWorkspaceId(
  client: TaskCliClientOptions,
  flags: ReadonlyMap<string, string | true>,
  cwd: string,
): Promise<string> {
  const explicitWorkspace = flagStr(flags, '--workspace');
  if (explicitWorkspace !== undefined) return explicitWorkspace;

  const newWorkspace = flagStr(flags, '--new-workspace');
  if (newWorkspace !== undefined && newWorkspace !== 'local' && newWorkspace !== 'worktree') {
    throw new TaskCliError(
      '--new-workspace must be "local" or "worktree".',
      TASK_CLI_EXIT.usage,
      'INVALID_OPTION',
    );
  }

  const api = createCairnApiClient(taskApiTransport(client));
  const cwdFlag = flagStr(flags, '--cwd');
  const resolvedDir = resolve(cwdFlag ?? cwd);
  const projects = await api.projects.ls<ProjectSummary[]>();

  if (newWorkspace === undefined) {
    const byPath = projects.find(
      (proj) => proj.localPath != null && resolve(proj.localPath) === resolvedDir,
    );
    if (byPath !== undefined) return byPath.id;
    if (cwdFlag === undefined && projects[0] !== undefined) return projects[0].id;
  }

  const created = await api.projects.create<ProjectSummary>({
    kind: 'local',
    localPath: resolvedDir,
    name: basename(resolvedDir) || 'workspace',
  });
  return created.id;
}

interface CoordinatorDispatchError {
  readonly message: string;
  readonly provider?: string;
  readonly model?: string;
}

function parseCoordinatorTurnError(content: unknown): CoordinatorDispatchError | null {
  let record: Record<string, unknown> | null = null;
  if (typeof content === 'string') {
    try {
      const parsed: unknown = JSON.parse(content);
      if (parsed !== null && typeof parsed === 'object') {
        record = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (content !== null && typeof content === 'object') {
    record = content as Record<string, unknown>;
  }
  if (record === null || record.kind !== 'chief_turn_error') return null;
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  if (message.length === 0) return null;
  const provider =
    typeof record.provider === 'string' && record.provider.trim().length > 0
      ? record.provider.trim()
      : undefined;
  const model =
    typeof record.model === 'string' && record.model.trim().length > 0
      ? record.model.trim()
      : undefined;
  return {
    message,
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

async function findCoordinatorDispatchError(
  client: TaskCliClientOptions,
  todo: TodoSummary,
): Promise<CoordinatorDispatchError | null> {
  try {
    const teamId =
      typeof todo.teamId === 'string' && todo.teamId.trim().length > 0
        ? todo.teamId
        : await resolveDefaultTeamId(client);
    const threadId =
      (todo.projectId
        ? await findCoordinatorThreadId(client, teamId, { projectId: todo.projectId })
        : null) ?? (await findCoordinatorThreadId(client, teamId, {}));
    if (threadId === null) return null;
    const api = createCairnApiClient(taskApiTransport(client));
    const page = await api.conversations.messages<MessagesResponse>(threadId, 20);
    const marker = `(todo:${todo.id})`;
    let latestDispatchId: string | null = null;
    for (let i = page.messages.length - 1; i >= 0; i -= 1) {
      const msg = page.messages[i];
      if (
        msg?.role === 'user' &&
        typeof msg.id === 'string' &&
        contentToText(msg.content).includes(marker)
      ) {
        latestDispatchId = msg.id;
        break;
      }
    }
    if (latestDispatchId === null) return null;
    const errorId = `chief-err-${latestDispatchId}`;
    const errMsg = page.messages.find((msg) => msg.role === 'system' && msg.id === errorId);
    if (errMsg === undefined) return null;
    return parseCoordinatorTurnError(errMsg.content);
  } catch {
    return null;
  }
}

async function waitForTask(
  client: TaskCliClientOptions,
  taskId: string,
  options: {
    readonly pollMs: number;
    readonly timeoutMs: number;
    readonly schema: JsonSchemaObject | null;
    readonly json: boolean;
    readonly quiet: boolean;
  },
  io: TaskCliIo,
): Promise<number> {
  const api = createCairnApiClient(taskApiTransport(client));
  const deadline = Date.now() + options.timeoutMs;
  let todo = await api.todos.get<TodoSummary>(taskId);

  while (!isSettledTodoPhase(todo.phase) && !isWaitingPhase(todo.phase)) {
    if (todo.phase === 'todo' && conversationIdOf(todo) === null) {
      const dispatchErr = await findCoordinatorDispatchError(client, todo);
      if (dispatchErr !== null) {
        todo = await api.todos.get<TodoSummary>(taskId);
        if (todo.phase === 'todo' && conversationIdOf(todo) === null) {
          throw new TaskCliError(
            `Coordinator failed to dispatch task ${taskId}: ${dispatchErr.message}`,
            TASK_CLI_EXIT.failed,
            'COORDINATOR_DISPATCH_FAILED',
            {
              taskId,
              phase: todo.phase,
              coordinatorError: dispatchErr.message,
              ...(dispatchErr.provider !== undefined ? { provider: dispatchErr.provider } : {}),
              ...(dispatchErr.model !== undefined ? { model: dispatchErr.model } : {}),
            },
          );
        }
        if (isSettledTodoPhase(todo.phase) || isWaitingPhase(todo.phase)) {
          break;
        }
      }
    }
    if (Date.now() >= deadline) {
      throw new TaskCliError(
        `Timed out waiting for task ${taskId} (phase: ${todo.phase}).`,
        TASK_CLI_EXIT.timeout,
        'WAIT_TIMEOUT',
        { taskId, phase: todo.phase },
      );
    }
    await new Promise((r) => setTimeout(r, options.pollMs));
    todo = await api.todos.get<TodoSummary>(taskId);
  }

  let output = '';
  const convId = conversationIdOf(todo);
  if (convId !== null) {
    const page = await api.conversations.messages<MessagesResponse>(convId, 50);
    output = lastAssistantOutput(page.messages);
  }

  const succeeded = todo.phase === 'done' || todo.phase === 'waiting_merge';
  let structured: unknown;
  if (options.schema !== null && succeeded) {
    const checked = validateAgainstSchema(options.schema, output);
    if (!checked.valid) {
      throw new TaskCliError(
        `Output failed --output-schema validation: ${checked.errors.join('; ')}`,
        TASK_CLI_EXIT.schema,
        'SCHEMA_VALIDATION_FAILED',
        { taskId, errors: checked.errors, output },
      );
    }
    structured = checked.parsed;
  }

  if (options.quiet) {
    if (structured !== undefined) {
      io.writeOut(`${JSON.stringify(structured)}\n`);
    } else if (output.length > 0) {
      io.writeOut(`${output}\n`);
    } else {
      io.writeOut(`${todo.id}\n`);
    }
  } else if (options.json) {
    io.writeOut(
      `${JSON.stringify({
        ok: succeeded,
        taskId: todo.id,
        phase: todo.phase,
        todo,
        output,
        ...(structured !== undefined ? { structured } : {}),
      })}\n`,
    );
  } else {
    io.writeOut(`${todo.id}\t${todo.phase}\t${todo.title}\n`);
    if (output.length > 0) io.writeOut(`${output}\n`);
  }

  return succeeded ? TASK_CLI_EXIT.done : TASK_CLI_EXIT.failed;
}

async function streamTaskLogs(
  client: TaskCliClientOptions,
  taskId: string,
  options: {
    readonly tail?: number;
    readonly follow: boolean;
    readonly json: boolean;
    readonly attach: boolean;
  },
  io: TaskCliIo,
): Promise<number> {
  const api = createCairnApiClient(taskApiTransport(client));
  const todo = await api.todos.get<TodoSummary>(taskId);
  const convId = conversationIdOf(todo);
  if (convId === null) {
    throw new TaskCliError(
      `Task ${taskId} has no conversation stream yet.`,
      TASK_CLI_EXIT.failed,
      'NO_CONVERSATION',
    );
  }
  const limit = options.tail ?? 100;
  const page = await api.conversations.messages<MessagesResponse>(convId, limit);
  const initial = options.tail !== undefined ? page.messages.slice(-options.tail) : page.messages;
  for (const msg of initial) {
    io.writeOut(options.json ? `${JSON.stringify(msg)}\n` : `${formatMessageLine(msg)}\n`);
  }
  if (!options.follow && !options.attach) return TASK_CLI_EXIT.done;

  io.writeErr(
    options.attach
      ? `Attached to task ${taskId} (${convId})...\n`
      : `Following logs for task ${taskId}...\n`,
  );
  await streamTaskSse(client, conversationStreamPath(convId), (payload) => {
    if (payload !== null && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      if (record.type === 'ping') return true;
      if (options.json) {
        io.writeOut(`${JSON.stringify(record)}\n`);
      } else {
        const typeLabel = typeof record.type === 'string' ? record.type : 'event';
        const text =
          typeof record.content === 'string'
            ? record.content
            : typeof record.message === 'object' && record.message !== null
              ? formatMessageLine(record.message as MessageSummary)
              : JSON.stringify(record);
        io.writeOut(`[${typeLabel}] ${text}\n`);
      }
      if (record.type === 'done' || record.type === 'closed' || record.type === 'failed') {
        return false;
      }
    }
    return true;
  });
  return TASK_CLI_EXIT.done;
}

export async function executeTaskSubcommand(
  subcommand: TaskCliSubcommand,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  target: ResolvedTaskTarget,
  io: TaskCliIo,
): Promise<number> {
  const client: TaskCliClientOptions = {
    target,
    ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
  };
  const api = createCairnApiClient(taskApiTransport(client));
  const json = flagBool(flags, '--json');
  const quiet = flagBool(flags, '-q', '--quiet');
  const cwd = io.cwd ?? process.cwd();

  switch (subcommand) {
    case 'stop':
      if (flagBool(flags, '--chat')) {
        return executeChatSubcommand('stop-chat', positional, flags, json, client, io);
      }
      return executeLifecycleSubcommand(subcommand, positional, json, client, io);
    case 'cancel':
    case 'retry':
    case 'archive':
      return executeLifecycleSubcommand(subcommand, positional, json, client, io);
    case 'questions':
    case 'answer':
    case 'approve':
    case 'decline':
      return executeQuestionsSubcommand(subcommand, positional, flags, json, client, io);
    case 'artifacts':
    case 'helpers':
    case 'pr':
      return executeInspectSubcommand(subcommand, positional, flags, json, client, io);
    case 'chat':
    case 'history':
    case 'steer':
      return executeChatSubcommand(subcommand, positional, flags, json, client, io);
    case 'memory':
      return executeMemorySubcommand(positional, flags, json, client, io);
    case 'api':
      return executeApiSubcommand(positional, flags, client, io);
    case 'run': {
      const waitFlag = flagBool(flags, '--wait');
      const noWaitFlag = flagBool(flags, '--no-wait');
      if (waitFlag && noWaitFlag) {
        throw new TaskCliError(
          'Cannot specify both --wait and --no-wait.',
          TASK_CLI_EXIT.usage,
          'INVALID_OPTION',
        );
      }
      const pollMs = parsePositiveInt(flagStr(flags, '--poll-ms'), '--poll-ms') ?? DEFAULT_POLL_MS;
      const timeoutMs =
        parsePositiveInt(flagStr(flags, '--timeout'), '--timeout') ?? DEFAULT_WAIT_TIMEOUT_MS;
      const schemaFlag = flagStr(flags, '--output-schema');
      const schema = schemaFlag !== undefined ? parseOutputSchema(schemaFlag) : null;
      const harness = flagStr(flags, '--harness') ?? flagStr(flags, '--provider');
      const model = flagStr(flags, '--model');
      const effort = flagStr(flags, '--effort');
      const machineId = flagStr(flags, '--machine');
      const helperPolicy = flagStr(flags, '--helper-policy');
      if (effort !== undefined && !VALID_EFFORTS.has(effort)) {
        throw new TaskCliError(
          `--effort must be one of: ${THINKING_LEVELS.join(', ')}.`,
          TASK_CLI_EXIT.usage,
          'INVALID_OPTION',
        );
      }
      if (helperPolicy !== undefined && !VALID_HELPER_POLICIES.has(helperPolicy)) {
        throw new TaskCliError(
          '--helper-policy must be "inherit" or "none".',
          TASK_CLI_EXIT.usage,
          'INVALID_OPTION',
        );
      }
      const wantsDashStdin = positional.includes('-');
      const promptParts = positional.filter((part) => part !== '-');
      let stdinText = '';
      if (io.stdin !== undefined && (wantsDashStdin || io.stdinIsTty === false)) {
        stdinText = (await readStreamText(io.stdin)).trim();
      }
      const promptText = promptParts.join(' ').trim();
      const combined = [promptText, stdinText].filter((s) => s.length > 0).join('\n\n');
      if (!combined) {
        throw new TaskCliError(
          `Prompt is required.\n${taskCliUsage(io.command)}`,
          TASK_CLI_EXIT.usage,
          'MISSING_PROMPT',
        );
      }
      const specParts = [combined];
      if (schema !== null) specParts.push(buildSchemaPromptInstruction(schema));
      const spec = specParts.join('\n\n');
      const title = deriveTitle(promptText || combined, flagStr(flags, '--title'));
      const projectId = await resolveWorkspaceId(client, flags, cwd);
      const createBody: Record<string, unknown> = { title, spec, start: true };
      if (machineId !== undefined) createBody.machineId = machineId;
      if (model !== undefined) createBody.model = model;
      if (effort !== undefined) createBody.effort = effort;
      if (harness !== undefined) createBody.harness = harness;
      if (helperPolicy !== undefined) createBody.helperPolicy = helperPolicy;
      const todo = await api.todos.create<TodoSummary>(projectId, createBody);
      if (noWaitFlag) {
        if (quiet) io.writeOut(`${todo.id}\n`);
        else if (json) io.writeOut(`${JSON.stringify({ ok: true, taskId: todo.id, todo })}\n`);
        else io.writeOut(`${todo.id}\t${todo.phase}\t${todo.title}\n`);
        return TASK_CLI_EXIT.done;
      }
      return waitForTask(
        client,
        todo.id,
        {
          pollMs,
          timeoutMs,
          schema,
          json,
          quiet,
        },
        io,
      );
    }
    case 'ls': {
      const includeAll = flagBool(flags, '--all');
      const section = flagStr(flags, '--section');
      const sectionOpt = section !== undefined ? { section } : {};
      let tasks: TodoSummary[];
      if (includeAll) {
        const [activeTasks, archivedTasks] = await Promise.all([
          api.todos.ls<TodoSummary[]>(sectionOpt),
          api.todos.ls<TodoSummary[]>({ ...sectionOpt, archived: true }),
        ]);
        const seen = new Set<string>();
        tasks = [...activeTasks, ...archivedTasks].filter((task) => {
          if (seen.has(task.id)) return false;
          seen.add(task.id);
          return true;
        });
      } else {
        tasks = await api.todos.ls<TodoSummary[]>(sectionOpt);
      }
      if (json) io.writeOut(`${JSON.stringify({ tasks })}\n`);
      else if (tasks.length === 0) io.writeOut('No tasks found.\n');
      else io.writeOut(`${tasks.map((t) => `${t.id}\t${t.phase}\t${t.title}`).join('\n')}\n`);
      return TASK_CLI_EXIT.done;
    }
    case 'wait': {
      const taskId = requireTaskId(positional, io.command);
      const schemaFlag = flagStr(flags, '--output-schema');
      const schema = schemaFlag !== undefined ? parseOutputSchema(schemaFlag) : null;
      return waitForTask(
        client,
        taskId,
        {
          pollMs: parsePositiveInt(flagStr(flags, '--poll-ms'), '--poll-ms') ?? DEFAULT_POLL_MS,
          timeoutMs:
            parsePositiveInt(flagStr(flags, '--timeout'), '--timeout') ?? DEFAULT_WAIT_TIMEOUT_MS,
          schema,
          json,
          quiet,
        },
        io,
      );
    }
    case 'logs': {
      const taskId = requireTaskId(positional, io.command);
      const tail = parsePositiveInt(flagStr(flags, '--tail'), '--tail');
      const follow = flagBool(flags, '-f', '--follow');
      return streamTaskLogs(
        client,
        taskId,
        { ...(tail !== undefined ? { tail } : {}), follow, json, attach: false },
        io,
      );
    }
    case 'attach': {
      const taskId = requireTaskId(positional, io.command);
      return streamTaskLogs(client, taskId, { tail: 25, follow: true, json, attach: true }, io);
    }
    case 'send': {
      const taskId = requireTaskId(positional, io.command);
      const rest = positional.slice(1);
      const wantsDash = rest.includes('-');
      const inlineText = rest
        .filter((part) => part !== '-')
        .join(' ')
        .trim();
      const stdinText =
        io.stdin !== undefined && (wantsDash || (!inlineText && io.stdinIsTty === false))
          ? (await readStreamText(io.stdin)).trim()
          : '';
      const content = [inlineText, stdinText].filter((s) => s.length > 0).join('\n\n');
      if (!content) {
        throw new TaskCliError(
          'Follow-up message text is required.',
          TASK_CLI_EXIT.usage,
          'MISSING_MESSAGE',
        );
      }
      const result = await api.todos.send<{
        todoId: string;
        conversationId: string;
        delivered: unknown;
      }>(taskId, content, `cli-${randomUUID()}`);
      if (json) io.writeOut(`${JSON.stringify({ ok: true, ...result })}\n`);
      else io.writeOut(`Sent follow-up to ${result.todoId} (${result.conversationId})\n`);
      return TASK_CLI_EXIT.done;
    }
    case 'status': {
      const [instanceRes, tasks] = await Promise.all([
        api.instance.get<Record<string, unknown>>(),
        api.todos.ls<TodoSummary[]>(),
      ]);
      const activeCount = tasks.filter((t) => !isTerminalTodoPhase(t.phase)).length;
      const summary = {
        ok: true,
        target: target.display,
        transport: target.transport,
        instance: instanceRes,
        tasks: { total: tasks.length, active: activeCount },
      };
      if (json) {
        io.writeOut(`${JSON.stringify(summary)}\n`);
      } else {
        const inner =
          instanceRes.instance && typeof instanceRes.instance === 'object'
            ? (instanceRes.instance as Record<string, unknown>)
            : instanceRes;
        const name = typeof inner.name === 'string' ? inner.name : String(inner.id ?? 'cairn');
        io.writeOut(
          `Connected to ${target.display} (${name}) — ${activeCount} active / ${tasks.length} total tasks\n`,
        );
      }
      return TASK_CLI_EXIT.done;
    }
    case 'open': {
      const rawDir = positional[0] ?? '.';
      const resolvedDir = resolve(cwd, rawDir);
      const projects = await api.projects.ls<ProjectSummary[]>();
      let proj = projects.find(
        (item) => item.localPath != null && resolve(item.localPath) === resolvedDir,
      );
      let created = false;
      if (proj === undefined) {
        proj = await api.projects.create<ProjectSummary>({
          kind: 'local',
          localPath: resolvedDir,
          name: flagStr(flags, '--name') ?? (basename(resolvedDir) || 'workspace'),
        });
        created = true;
      }
      const url = `${target.baseUrl}/projects/${encodeURIComponent(proj.id)}`;
      if (json) io.writeOut(`${JSON.stringify({ ok: true, created, project: proj, url })}\n`);
      else io.writeOut(`${proj.id}\t${proj.name}\t${resolvedDir}\t${url}\n`);
      return TASK_CLI_EXIT.done;
    }
  }
}
