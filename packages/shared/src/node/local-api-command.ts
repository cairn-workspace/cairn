import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { resolveAttachmentMime } from '../protocol/attachment-types.js';
import {
  LOCAL_API_DIR_NAME,
  LOCAL_API_TOKEN_FILE,
  LOCAL_API_URL_FILE,
  type LocalApiMessagesResponse,
  type LocalApiPendingResponse,
  type LocalApiUploadResponse,
} from '../protocol/local-api.js';
import type { AskUserAnswer } from '../protocol/message.js';
import { BRAND, ENV_VARS } from '../ui-tokens/brand.js';

export interface LocalApiCommandIo {
  command: string;
  env: NodeJS.ProcessEnv;
  stdin?: Readable;
  writeOut(text: string): void;
  writeErr(text: string): void;
}

const EXIT = { done: 0, failed: 1, usage: 2, unreachable: 5 } as const;
const LOCAL_API_TIMEOUT_MS = 30_000;

function localApiUsage(command: string): string {
  return `Usage:
  ${command} local-api status [--json]
  ${command} local-api projects [--json]
  ${command} local-api schedules [--json]
  ${command} local-api send <text|-> [--thread <id>] [--project <id>] [--origin <typed|woken>] [--attach <file>...] [--id <key>] [--tz <tz>] [--json]
  ${command} local-api messages [--thread <id>] [--project <id>] [--limit <n>] [--json]
  ${command} local-api presence <online|away> [--thread <id>] [--idle-sec <n>] [--client-id <id>] [--json]
  ${command} local-api schedule-run <scheduleId> [--json]
  ${command} local-api pending [--json]
  ${command} local-api answer <questionId> <answer...> [--json]
  ${command} local-api respond <requestId> <accept|decline> [--json]`;
}

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

export function localApiStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeOverride?: string,
): string {
  const override = env[ENV_VARS.localApiDir];
  if (override !== undefined && override !== '') return resolve(override);
  const home = resolve(homeOverride ?? env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName));
  return join(home, LOCAL_API_DIR_NAME);
}

async function readConnection(dir: string): Promise<{ url: string; token: string }> {
  try {
    const [url, token] = await Promise.all([
      readFile(join(dir, LOCAL_API_URL_FILE), 'utf8'),
      readFile(join(dir, LOCAL_API_TOKEN_FILE), 'utf8'),
    ]);
    const trimmedUrl = url.trim();
    const trimmedToken = token.trim();
    if (!trimmedUrl || !trimmedToken) throw new Error('empty local-api credentials');
    return { url: trimmedUrl, token: trimmedToken };
  } catch {
    throw new CliError(
      `Local scripts API is not running (no active state files in ${dir}). Start the Cairn server (enabled by default on 127.0.0.1 unless disabled with ${ENV_VARS.localApi}=0).`,
      EXIT.unreachable,
    );
  }
}

async function requestLocalApi<T>(
  target: { url: string; token: string },
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${target.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${target.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(LOCAL_API_TIMEOUT_MS),
    });
  } catch {
    throw new CliError(`Local scripts API did not answer at ${target.url}.`, EXIT.unreachable);
  }
  const raw = await response.text();
  let parsed: unknown = null;
  let parseFailed = false;
  if (raw.trim() !== '') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parseFailed = true;
    }
  }
  if (response.ok) {
    if (parseFailed || parsed === null) {
      throw new CliError('Local scripts API returned invalid JSON.', EXIT.failed);
    }
    return parsed as T;
  }
  const reason =
    parsed !== null &&
    typeof parsed === 'object' &&
    'error' in parsed &&
    typeof (parsed as { error?: unknown }).error === 'string'
      ? (parsed as { error: string }).error
      : `HTTP ${response.status}`;
  if (response.status === 401 || response.status === 403) {
    throw new CliError(reason, response.status === 401 ? EXIT.unreachable : EXIT.failed);
  }
  throw new CliError(reason, EXIT.failed);
}

const ALLOWED_VALUE_FLAGS = new Set([
  '--thread',
  '--project',
  '--id',
  '--tz',
  '--origin',
  '--attach',
  '--limit',
  '--idle-sec',
  '--client-id',
]);
const REPEATABLE_FLAGS = new Set(['--attach']);
const ALLOWED_FLAGS_BY_SUBCOMMAND: Readonly<Record<string, ReadonlySet<string>>> = {
  send: new Set(['--thread', '--project', '--id', '--tz', '--origin', '--attach']),
  messages: new Set(['--thread', '--project', '--limit']),
  presence: new Set(['--thread', '--idle-sec', '--client-id']),
};

function parseCliArgs(argv: readonly string[]): {
  positional: string[];
  flags: Map<string, string | true>;
  multiFlags: Map<string, string[]>;
} {
  const booleanFlags = new Set(['--json', '--help', '-h']);
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const multiFlags = new Map<string, string[]>();
  const recordValue = (key: string, value: string) => {
    if (REPEATABLE_FLAGS.has(key)) {
      const list = multiFlags.get(key) ?? [];
      list.push(value);
      multiFlags.set(key, list);
      return;
    }
    flags.set(key, value);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positional.push(arg);
      continue;
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      const eqIdx = arg.indexOf('=');
      const key = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      if (!ALLOWED_VALUE_FLAGS.has(key)) throw new CliError(`Unknown option ${key}.`, EXIT.usage);
      if (value.trim() === '') throw new CliError(`${key} requires a value.`, EXIT.usage);
      recordValue(key, value);
      continue;
    }
    if (booleanFlags.has(arg)) {
      flags.set(arg, true);
      continue;
    }
    if (!ALLOWED_VALUE_FLAGS.has(arg)) throw new CliError(`Unknown option ${arg}.`, EXIT.usage);
    const value = argv[++i];
    if (value === undefined || value.startsWith('-') || value.trim() === '') {
      throw new CliError(`${arg} requires a value.`, EXIT.usage);
    }
    recordValue(arg, value);
  }
  return { positional, flags, multiFlags };
}

async function readStdinText(stdin: Readable = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function matchOptionLabel(options: readonly { label: string }[], raw: string): string {
  const needle = raw.trim().toLowerCase();
  return options.find((opt) => opt.label.trim().toLowerCase() === needle)?.label ?? raw.trim();
}

function buildAnswers(
  pending: LocalApiPendingResponse,
  questionId: string,
  answerArgs: readonly string[],
): AskUserAnswer[] {
  const entry = pending.questions.find((q) => q.requestId === questionId);
  if (entry === undefined) {
    throw new CliError(`Pending question ${questionId} not found.`, EXIT.failed);
  }
  if (answerArgs.length === 0) {
    throw new CliError('Provide an answer value.', EXIT.usage);
  }
  if (entry.questions.length === 1) {
    const q = entry.questions[0];
    if (q === undefined) {
      throw new CliError(`Pending question ${questionId} has no prompts.`, EXIT.failed);
    }
    if (q.options.length === 0) {
      const text = answerArgs.join(' ').trim();
      if (!text) throw new CliError('Answer text cannot be empty.', EXIT.usage);
      return [{ header: q.header, text }];
    }
    if (q.multiSelect === true) {
      const choices = answerArgs.map((arg) => arg.trim());
      if (choices.some((arg) => arg === '')) {
        throw new CliError('Answer value cannot be empty.', EXIT.usage);
      }
      return [
        { header: q.header, choices: choices.map((arg) => matchOptionLabel(q.options, arg)) },
      ];
    }
    const single = answerArgs.join(' ').trim();
    if (!single) throw new CliError('Answer value cannot be empty.', EXIT.usage);
    return [{ header: q.header, choices: [matchOptionLabel(q.options, single)] }];
  }
  if (answerArgs.length !== entry.questions.length) {
    throw new CliError(
      `Question ${questionId} expects ${entry.questions.length} answers, got ${answerArgs.length}.`,
      EXIT.usage,
    );
  }
  return entry.questions.map((q, index) => {
    const raw = (answerArgs[index] ?? '').trim();
    if (!raw) throw new CliError(`Answer for ${q.header} cannot be empty.`, EXIT.usage);
    if (q.options.length === 0) {
      return { header: q.header, text: raw };
    }
    return { header: q.header, choices: [matchOptionLabel(q.options, raw)] };
  });
}

async function execute(
  positional: readonly string[],
  flags: Map<string, string | true>,
  multiFlags: Map<string, string[]>,
  io: LocalApiCommandIo,
): Promise<{ data: unknown; text: string }> {
  const usage = localApiUsage(io.command);
  const [sub, ...rest] = positional;
  if (flags.has('--help') || flags.has('-h') || sub === 'help') {
    throw new CliError(usage, EXIT.done);
  }
  if (!sub) {
    throw new CliError(usage, EXIT.usage);
  }
  const allowedForSub = ALLOWED_FLAGS_BY_SUBCOMMAND[sub];
  for (const flag of [...flags.keys(), ...multiFlags.keys()]) {
    if (ALLOWED_VALUE_FLAGS.has(flag) && !allowedForSub?.has(flag)) {
      throw new CliError(`Unknown option ${flag} for ${sub}.`, EXIT.usage);
    }
  }
  const connect = () => readConnection(localApiStateDir(io.env));

  switch (sub) {
    case 'status': {
      if (rest.length > 0) throw new CliError(usage, EXIT.usage);
      const target = await connect();
      const data = await requestLocalApi<{ ok: boolean; teamId: string; port: number }>(
        target,
        'GET',
        '/v1/status',
      );
      return { data, text: `Running at ${target.url} (team ${data.teamId})` };
    }
    case 'projects': {
      if (rest.length > 0) throw new CliError(usage, EXIT.usage);
      const target = await connect();
      const projects = await requestLocalApi<Array<{ id: string; name: string }>>(
        target,
        'GET',
        '/v1/projects',
      );
      return {
        data: { projects },
        text: projects.map((p) => `${p.id}\t${p.name}`).join('\n'),
      };
    }
    case 'schedules': {
      if (rest.length > 0) throw new CliError(usage, EXIT.usage);
      const target = await connect();
      const schedules = await requestLocalApi<
        Array<{ id: string; kind: string; enabled: boolean; prompt?: string | null }>
      >(target, 'GET', '/v1/schedules');
      return {
        data: { schedules },
        text: schedules
          .map(
            (s) =>
              `${s.id}\t${s.enabled ? 'enabled' : 'paused'}\t${s.kind}\t${(s.prompt ?? '').slice(0, 60)}`,
          )
          .join('\n'),
      };
    }
    case 'send': {
      const [rawText, ...extra] = rest;
      if (!rawText || extra.length > 0) throw new CliError(usage, EXIT.usage);
      const baseText = rawText === '-' ? await readStdinText(io.stdin) : rawText;
      if (baseText.trim() === '') throw new CliError('Message text is required.', EXIT.usage);
      const originFlag = flags.get('--origin');
      if (typeof originFlag === 'string' && originFlag !== 'typed' && originFlag !== 'woken') {
        throw new CliError('--origin must be typed or woken.', EXIT.usage);
      }
      const target = await connect();
      const attachPaths = multiFlags.get('--attach') ?? [];
      const attachmentTokens: string[] = [];
      for (const rawPath of attachPaths) {
        const absPath = resolve(rawPath);
        let bytes: Buffer;
        try {
          bytes = await readFile(absPath);
        } catch {
          throw new CliError(`Cannot read attachment file: ${rawPath}`, EXIT.failed);
        }
        const fileName = basename(absPath);
        const mimeType =
          resolveAttachmentMime(fileName, 'application/octet-stream') ?? 'application/octet-stream';
        const uploaded = await requestLocalApi<LocalApiUploadResponse>(
          target,
          'POST',
          '/v1/uploads',
          {
            fileName,
            mimeType,
            contentBase64: bytes.toString('base64'),
            scope: 'message',
          },
        );
        attachmentTokens.push(uploaded.token);
      }
      const text =
        attachmentTokens.length === 0 ? baseText : `${baseText}\n${attachmentTokens.join('\n')}`;
      const threadId = flags.get('--thread');
      const projectId = flags.get('--project');
      const clientMessageId = flags.get('--id');
      const tz = flags.get('--tz');
      const body = {
        text,
        ...(typeof threadId === 'string' ? { threadId } : {}),
        ...(typeof projectId === 'string' ? { projectId } : {}),
        ...(typeof clientMessageId === 'string' ? { clientMessageId } : {}),
        ...(typeof tz === 'string' ? { tz } : {}),
        ...(typeof originFlag === 'string' ? { origin: originFlag } : {}),
      };
      const data = await requestLocalApi<{
        ok: boolean;
        threadId: string;
        messageId: string;
        replayed: boolean;
      }>(target, 'POST', '/v1/coordinator/messages', body);
      return {
        data,
        text: `Queued message ${data.messageId} on thread ${data.threadId}${data.replayed ? ' (replayed)' : ''}`,
      };
    }
    case 'messages': {
      if (rest.length > 0) throw new CliError(usage, EXIT.usage);
      const limitFlag = flags.get('--limit');
      if (typeof limitFlag === 'string') {
        const parsedLimit = Number.parseInt(limitFlag, 10);
        if (
          !Number.isFinite(parsedLimit) ||
          parsedLimit < 1 ||
          parsedLimit > 200 ||
          String(parsedLimit) !== limitFlag
        ) {
          throw new CliError('--limit must be an integer between 1 and 200.', EXIT.usage);
        }
      }
      const params = new URLSearchParams();
      const threadId = flags.get('--thread');
      const projectId = flags.get('--project');
      if (typeof threadId === 'string') params.set('threadId', threadId);
      if (typeof projectId === 'string') params.set('projectId', projectId);
      if (typeof limitFlag === 'string') params.set('limit', limitFlag);
      const qs = params.toString();
      const target = await connect();
      const data = await requestLocalApi<LocalApiMessagesResponse>(
        target,
        'GET',
        `/v1/coordinator/messages${qs ? `?${qs}` : ''}`,
      );
      const lines = data.messages.map((m) => {
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        return `${m.role}\t${m.id}\t${text.replace(/\s+/g, ' ').slice(0, 120)}`;
      });
      return {
        data,
        text:
          lines.length === 0
            ? `No messages on thread ${data.threadId || '(none)'}.`
            : lines.join('\n'),
      };
    }
    case 'presence': {
      const [state, ...extra] = rest;
      if ((state !== 'online' && state !== 'away') || extra.length > 0) {
        throw new CliError(usage, EXIT.usage);
      }
      const idleFlag = flags.get('--idle-sec');
      let idleSec: number | undefined;
      if (typeof idleFlag === 'string') {
        const parsed = Number.parseInt(idleFlag, 10);
        if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== idleFlag) {
          throw new CliError('--idle-sec must be a non-negative integer.', EXIT.usage);
        }
        idleSec = parsed;
      }
      const threadId = flags.get('--thread');
      const clientId = flags.get('--client-id');
      const target = await connect();
      const data = await requestLocalApi<{ ok: boolean; accepted: boolean; state: string }>(
        target,
        'POST',
        '/v1/presence',
        {
          state,
          ...(typeof threadId === 'string' ? { threadId } : {}),
          ...(idleSec !== undefined ? { idleSec } : {}),
          ...(typeof clientId === 'string' ? { clientId } : {}),
        },
      );
      return { data, text: `Presence set to ${data.state}` };
    }
    case 'schedule-run': {
      const [rawScheduleId, ...extra] = rest;
      const scheduleId = rawScheduleId?.trim();
      if (!scheduleId || extra.length > 0) throw new CliError(usage, EXIT.usage);
      const target = await connect();
      const data = await requestLocalApi<{ ok: boolean; schedule: { id: string } }>(
        target,
        'POST',
        `/v1/schedules/${encodeURIComponent(scheduleId)}/run`,
      );
      return { data, text: `Triggered schedule ${data.schedule.id}` };
    }
    case 'pending': {
      if (rest.length > 0) throw new CliError(usage, EXIT.usage);
      const target = await connect();
      const data = await requestLocalApi<LocalApiPendingResponse>(target, 'GET', '/v1/pending');
      const lines = [
        ...data.questions.map(
          (q) =>
            `question\t${q.requestId}\t${q.questions.map((item) => item.question).join(' | ')}`,
        ),
        ...data.approvals.map(
          (a) =>
            `approval\t${a.requestId}\t${a.actionId}${a.requiresPersonInApp ? '\t(person-in-app)' : ''}`,
        ),
      ];
      return {
        data,
        text: lines.length === 0 ? 'No pending questions or approvals.' : lines.join('\n'),
      };
    }
    case 'answer': {
      const [rawQuestionId, ...answerArgs] = rest;
      const questionId = rawQuestionId?.trim();
      if (!questionId || answerArgs.length === 0) throw new CliError(usage, EXIT.usage);
      if (answerArgs.every((arg) => arg.trim().length === 0)) {
        throw new CliError('Answer cannot be empty.', EXIT.usage);
      }
      const target = await connect();
      const pending = await requestLocalApi<LocalApiPendingResponse>(target, 'GET', '/v1/pending');
      const answers = buildAnswers(pending, questionId, answerArgs);
      const data = await requestLocalApi<{ ok: boolean }>(
        target,
        'POST',
        `/v1/questions/${encodeURIComponent(questionId)}/answer`,
        { answers },
      );
      return { data, text: `Answered question ${questionId}` };
    }
    case 'respond': {
      const [rawRequestId, decision, ...extra] = rest;
      const requestId = rawRequestId?.trim();
      if (!requestId || !decision || extra.length > 0) throw new CliError(usage, EXIT.usage);
      if (
        decision !== 'accept' &&
        decision !== 'decline' &&
        decision !== 'allow-once' &&
        decision !== 'refuse'
      ) {
        throw new CliError('Decision must be accept or decline.', EXIT.usage);
      }
      const target = await connect();
      const data = await requestLocalApi<{ ok: boolean; status: string }>(
        target,
        'POST',
        `/v1/approvals/${encodeURIComponent(requestId)}/respond`,
        { decision },
      );
      return { data, text: `Approval ${requestId}: ${data.status}` };
    }
    default:
      throw new CliError(usage, EXIT.usage);
  }
}

function hasJsonFlagBeforeDoubleDash(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') return false;
    if (token === '--json') return true;
  }
  return false;
}

export async function runLocalApiCommand(
  args: readonly string[],
  io: LocalApiCommandIo,
): Promise<number> {
  let json = hasJsonFlagBeforeDoubleDash(args);
  try {
    const { positional, flags, multiFlags } = parseCliArgs(args);
    json = flags.has('--json');
    const { data, text } = await execute(positional, flags, multiFlags, io);
    io.writeOut(json ? `${JSON.stringify(data)}\n` : text ? `${text}\n` : '');
    return EXIT.done;
  } catch (error) {
    const exitCode = error instanceof CliError ? error.exitCode : EXIT.failed;
    const message = error instanceof Error ? error.message : String(error);
    if (exitCode === EXIT.done) {
      io.writeOut(`${message}\n`);
    } else if (json) {
      io.writeOut(`${JSON.stringify({ ok: false, exitCode, error: message })}\n`);
    } else {
      io.writeErr(`${message}\n`);
    }
    return exitCode;
  }
}
