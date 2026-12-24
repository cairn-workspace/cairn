import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import {
  flagBool,
  flagStr,
  parsePositiveInt,
  type TaskCliSubcommand,
  taskCliUsage,
} from './args.js';
import { requestTaskApi, streamTaskSse, type TaskCliClientOptions } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import {
  buildSchemaPromptInstruction,
  type JsonSchemaObject,
  parseOutputSchema,
  validateAgainstSchema,
} from './schema.js';
import type { ResolvedTaskTarget } from './target.js';

export interface TaskCliIo {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdin?: Readable;
  readonly stdinIsTty?: boolean;
  readonly fetchImpl?: typeof fetch;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

interface TodoSummary {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly phase: string;
  readonly conversationId?: string | null;
  readonly latestBuildId?: string | null;
  readonly oarSessionId?: string | null;
  readonly updatedAt?: number;
}

interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly localPath?: string | null;
}

interface MessageSummary {
  readonly id?: string;
  readonly role?: string;
  readonly content?: unknown;
  readonly createdAt?: number;
}

interface MessagesResponse {
  readonly messages: readonly MessageSummary[];
}

function conversationIdOf(item: TodoSummary): string | null {
  return item.conversationId ?? item.latestBuildId ?? item.oarSessionId ?? null;
}

const TERMINAL_PHASES = new Set(['done', 'failed', 'closed']);
const DEFAULT_POLL_MS = 250;
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;

async function readStreamText(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter((s) => s.length > 0)
      .join('\n');
  }
  if (
    typeof content === 'object' &&
    'text' in content &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    return (content as { text: string }).text;
  }
  return JSON.stringify(content);
}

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

function formatMessageLine(msg: MessageSummary): string {
  const role = msg.role ?? 'event';
  const text = contentToText(msg.content).replaceAll('\n', ' ');
  return `[${role}] ${text}`;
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

  const cwdFlag = flagStr(flags, '--cwd');
  const resolvedDir = resolve(cwdFlag ?? cwd);
  const projects = await requestTaskApi<ProjectSummary[]>(client, 'GET', '/api/projects');

  if (newWorkspace === undefined) {
    const byPath = projects.find(
      (proj) => proj.localPath != null && resolve(proj.localPath) === resolvedDir,
    );
    if (byPath !== undefined) return byPath.id;
    if (cwdFlag === undefined && projects[0] !== undefined) return projects[0].id;
  }

  const created = await requestTaskApi<ProjectSummary>(client, 'POST', '/api/projects', {
    kind: 'local',
    localPath: resolvedDir,
    name: basename(resolvedDir) || 'workspace',
  });
  return created.id;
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
  const deadline = Date.now() + options.timeoutMs;
  let todo = await requestTaskApi<TodoSummary>(
    client,
    'GET',
    `/api/todos/${encodeURIComponent(taskId)}`,
  );

  while (!TERMINAL_PHASES.has(todo.phase)) {
    if (Date.now() >= deadline) {
      throw new TaskCliError(
        `Timed out waiting for task ${taskId} (phase: ${todo.phase}).`,
        TASK_CLI_EXIT.timeout,
        'WAIT_TIMEOUT',
        { taskId, phase: todo.phase },
      );
    }
    await new Promise((r) => setTimeout(r, options.pollMs));
    todo = await requestTaskApi<TodoSummary>(
      client,
      'GET',
      `/api/todos/${encodeURIComponent(taskId)}`,
    );
  }

  let output = '';
  const convId = conversationIdOf(todo);
  if (convId !== null) {
    const page = await requestTaskApi<MessagesResponse>(
      client,
      'GET',
      `/api/conversations/${encodeURIComponent(convId)}/messages?limit=50`,
    );
    output = lastAssistantOutput(page.messages);
  }

  let structured: unknown;
  if (options.schema !== null && todo.phase === 'done') {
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

  const succeeded = todo.phase === 'done';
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
  const todo = await requestTaskApi<TodoSummary>(
    client,
    'GET',
    `/api/todos/${encodeURIComponent(taskId)}`,
  );
  const convId = conversationIdOf(todo);
  if (convId === null) {
    throw new TaskCliError(
      `Task ${taskId} has no conversation stream yet.`,
      TASK_CLI_EXIT.failed,
      'NO_CONVERSATION',
    );
  }
  const limit = options.tail ?? 100;
  const page = await requestTaskApi<MessagesResponse>(
    client,
    'GET',
    `/api/conversations/${encodeURIComponent(convId)}/messages?limit=${limit}`,
  );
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
  await streamTaskSse(
    client,
    `/api/conversations/${encodeURIComponent(convId)}/stream`,
    (payload) => {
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
    },
  );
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
  const json = flagBool(flags, '--json');
  const quiet = flagBool(flags, '-q', '--quiet');
  const cwd = io.cwd ?? process.cwd();

  switch (subcommand) {
    case 'run': {
      const schemaFlag = flagStr(flags, '--output-schema');
      const schema = schemaFlag !== undefined ? parseOutputSchema(schemaFlag) : null;
      const harness = flagStr(flags, '--harness') ?? flagStr(flags, '--provider');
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
      const specParts: string[] = [];
      if (harness !== undefined) specParts.push(`[harness: ${harness}]`);
      specParts.push(combined);
      if (schema !== null) specParts.push(buildSchemaPromptInstruction(schema));
      const spec = specParts.join('\n\n');
      const title = deriveTitle(promptText || combined, flagStr(flags, '--title'));
      const projectId = await resolveWorkspaceId(client, flags, cwd);
      const todo = await requestTaskApi<TodoSummary>(
        client,
        'POST',
        `/api/projects/${encodeURIComponent(projectId)}/todos`,
        { title, spec, start: true },
      );
      if (flagBool(flags, '--no-wait')) {
        if (quiet) {
          io.writeOut(`${todo.id}\n`);
        } else if (json) {
          io.writeOut(`${JSON.stringify({ ok: true, taskId: todo.id, todo })}\n`);
        } else {
          io.writeOut(`${todo.id}\t${todo.phase}\t${todo.title}\n`);
        }
        return TASK_CLI_EXIT.done;
      }
      return waitForTask(
        client,
        todo.id,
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
    case 'ls': {
      const params = new URLSearchParams();
      if (flagBool(flags, '--all')) params.set('archived', '1');
      const section = flagStr(flags, '--section');
      if (section !== undefined) params.set('section', section);
      const query = params.toString();
      const tasks = await requestTaskApi<TodoSummary[]>(
        client,
        'GET',
        query ? `/api/todos?${query}` : '/api/todos',
      );
      if (json) {
        io.writeOut(`${JSON.stringify({ tasks })}\n`);
      } else if (tasks.length === 0) {
        io.writeOut('No tasks found.\n');
      } else {
        io.writeOut(`${tasks.map((t) => `${t.id}\t${t.phase}\t${t.title}`).join('\n')}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'wait': {
      const taskId = positional[0];
      if (!taskId) {
        throw new TaskCliError(
          `Task ID is required.\n${taskCliUsage(io.command)}`,
          TASK_CLI_EXIT.usage,
          'MISSING_TASK_ID',
        );
      }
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
      const taskId = positional[0];
      if (!taskId) {
        throw new TaskCliError(
          `Task ID is required.\n${taskCliUsage(io.command)}`,
          TASK_CLI_EXIT.usage,
          'MISSING_TASK_ID',
        );
      }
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
      const taskId = positional[0];
      if (!taskId) {
        throw new TaskCliError(
          `Task ID is required.\n${taskCliUsage(io.command)}`,
          TASK_CLI_EXIT.usage,
          'MISSING_TASK_ID',
        );
      }
      return streamTaskLogs(client, taskId, { tail: 25, follow: true, json, attach: true }, io);
    }
    case 'send': {
      const [taskId, ...rest] = positional;
      if (!taskId) {
        throw new TaskCliError(
          `Task ID is required.\n${taskCliUsage(io.command)}`,
          TASK_CLI_EXIT.usage,
          'MISSING_TASK_ID',
        );
      }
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
      const result = await requestTaskApi<{
        todoId: string;
        conversationId: string;
        delivered: unknown;
      }>(client, 'POST', `/api/todos/${encodeURIComponent(taskId)}/messages`, {
        content,
        clientMessageId: `cli-${randomUUID()}`,
      });
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, ...result })}\n`);
      } else {
        io.writeOut(`Sent follow-up to ${result.todoId} (${result.conversationId})\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'status': {
      const [instance, tasks] = await Promise.all([
        requestTaskApi<Record<string, unknown>>(client, 'GET', '/api/instance'),
        requestTaskApi<TodoSummary[]>(client, 'GET', '/api/todos'),
      ]);
      const activeCount = tasks.filter((t) => !TERMINAL_PHASES.has(t.phase)).length;
      const summary = {
        ok: true,
        target: target.display,
        transport: target.transport,
        instance,
        tasks: { total: tasks.length, active: activeCount },
      };
      if (json) {
        io.writeOut(`${JSON.stringify(summary)}\n`);
      } else {
        const name =
          typeof instance.name === 'string' ? instance.name : String(instance.id ?? 'cairn');
        io.writeOut(
          `Connected to ${target.display} (${name}) — ${activeCount} active / ${tasks.length} total tasks\n`,
        );
      }
      return TASK_CLI_EXIT.done;
    }
    case 'open': {
      const rawDir = positional[0] ?? '.';
      const resolvedDir = resolve(cwd, rawDir);
      const projects = await requestTaskApi<ProjectSummary[]>(client, 'GET', '/api/projects');
      let proj = projects.find(
        (item) => item.localPath != null && resolve(item.localPath) === resolvedDir,
      );
      let created = false;
      if (proj === undefined) {
        proj = await requestTaskApi<ProjectSummary>(client, 'POST', '/api/projects', {
          kind: 'local',
          localPath: resolvedDir,
          name: flagStr(flags, '--name') ?? (basename(resolvedDir) || 'workspace'),
        });
        created = true;
      }
      const url = `${target.baseUrl}/projects/${encodeURIComponent(proj.id)}`;
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, created, project: proj, url })}\n`);
      } else {
        io.writeOut(`${proj.id}\t${proj.name}\t${resolvedDir}\t${url}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
  }
}
