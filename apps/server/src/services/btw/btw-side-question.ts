import { resolveOarHarnessRuntime } from '@cairn/oar-runtime';
import {
  extractTextBlocks,
  type MachineOarWorkerControlAction,
  type MachineOarWorkerControlResultBody,
  redactSecrets,
  type StreamRecord,
} from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  chiefThread,
  message as messageTable,
  session,
} from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { coordinatorProviders } from '../coordinator/credentials.js';
import type { OarCoordinatorSupervisor } from '../coordinator/oar-coordinator-supervisor.js';
import { providerBinding } from '../coordinator/provider-binding.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import { createLightweightModels } from '../providers/lightweight-model.js';
import { requireTeamTodo } from '../tasks/tool-guards.js';

export interface BtwServiceContext {
  readonly db: Db;
  readonly team: { readonly id: string };
  readonly user: { readonly id: string };
  readonly secretBox: KeySecretBox;
  readonly machineHub: Pick<MachineWakeHub, 'isConnected'>;
  readonly oarCoordinatorSupervisor?: Pick<
    OarCoordinatorSupervisor,
    'hasSession' | 'askSideQuestion'
  >;
  readonly btwIsolatedAnswer?: BtwIsolatedAnswerFn;
  readonly store: OarStreamStore;
}

export interface BtwUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface BtwIsolatedAnswerRequest {
  readonly question: string;
  readonly transcript: string;
  readonly model?: string;
  readonly toolsDisabled: true;
  readonly systemPrompt: string;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
}

export interface BtwIsolatedAnswerResult {
  readonly answer: string;
  readonly usage?: BtwUsage;
}

export type BtwIsolatedAnswerFn = (
  request: BtwIsolatedAnswerRequest,
) => Promise<BtwIsolatedAnswerResult>;

export interface BtwSideQuestionResponse {
  readonly ok: boolean;
  readonly question: string;
  readonly answer?: string;
  readonly error?: string;
  readonly mode: 'native' | 'isolated_read_only';
  readonly cacheSafe: true;
  readonly toolsDisabled: true;
  readonly persisted: false;
  readonly runtime?: string;
  readonly usage?: BtwUsage;
}

const MAX_TRANSCRIPT_TURNS = 24;
const MAX_TRANSCRIPT_CHARS = 24_000;
const ISOLATED_BTW_TIMEOUT_MS = 25_000;

const ISOLATED_BTW_SYSTEM_PROMPT =
  'You are answering an ephemeral /btw side question about the current conversation. ' +
  'Answer directly and concisely from the provided conversation snapshot only. ' +
  'You have zero tools and must not claim to have executed commands or modified files.';

function payloadText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(payloadText).join('');
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['text', 'content', 'message']) {
      const text = payloadText(record[key]);
      if (text !== '') return text;
    }
  }
  return '';
}

function sanitizeTranscriptChunk(raw: unknown): string {
  const text = payloadText(raw).trim();
  if (text === '') return '';
  return String(redactSecrets(text).value ?? '').trim();
}

function formatTranscriptLines(entries: ReadonlyArray<{ role: string; text: string }>): string {
  const recent = entries.slice(-MAX_TRANSCRIPT_TURNS);
  const lines: string[] = [];
  let budget = MAX_TRANSCRIPT_CHARS;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const entry = recent[i];
    if (!entry) continue;
    const line = `${entry.role}: ${entry.text}`;
    if (line.length > budget) {
      if (lines.length === 0) {
        lines.unshift(line.slice(0, Math.max(0, budget)));
      }
      break;
    }
    lines.unshift(line);
    budget -= line.length + 1;
  }
  return lines.join('\n');
}

function transcriptFromOarRecords(records: readonly StreamRecord[]): string {
  const entries: Array<{ role: string; text: string }> = [];
  for (const record of records) {
    if (record.kind !== 'user' && record.kind !== 'assistant') continue;
    const text = sanitizeTranscriptChunk(record.payload);
    if (text === '') continue;
    entries.push({ role: record.kind === 'user' ? 'User' : 'Assistant', text });
  }
  return formatTranscriptLines(entries);
}

function transcriptFromMessageRows(
  rows: ReadonlyArray<{ role: string; content: unknown }>,
  header?: string,
): string {
  const entries: Array<{ role: string; text: string }> = [];
  if (header && header.trim() !== '') {
    entries.push({ role: 'Task', text: String(redactSecrets(header.trim()).value ?? '') });
  }
  for (const row of rows) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const text = sanitizeTranscriptChunk(row.content);
    if (text === '') continue;
    entries.push({ role: row.role === 'user' ? 'User' : 'Assistant', text });
  }
  return formatTranscriptLines(entries);
}

function runtimeSupportsNativeSideQuestion(runtimeId: string | null | undefined): boolean {
  if (!runtimeId || runtimeId === 'acp') return false;
  try {
    const runtime = resolveOarHarnessRuntime(runtimeId as never);
    return typeof runtime.sideQuestion === 'function';
  } catch {
    return false;
  }
}

function parseUsage(raw: unknown): BtwUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const inputTokens =
    typeof r.inputTokens === 'number'
      ? r.inputTokens
      : typeof r.input === 'number'
        ? r.input
        : undefined;
  const outputTokens =
    typeof r.outputTokens === 'number'
      ? r.outputTokens
      : typeof r.output === 'number'
        ? r.output
        : undefined;
  const cacheReadTokens =
    typeof r.cacheReadTokens === 'number'
      ? r.cacheReadTokens
      : typeof r.cacheRead === 'number'
        ? r.cacheRead
        : undefined;
  const cacheWriteTokens =
    typeof r.cacheWriteTokens === 'number'
      ? r.cacheWriteTokens
      : typeof r.cacheWrite === 'number'
        ? r.cacheWrite
        : undefined;
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

async function runIsolatedZeroToolAnswer(
  ctx: BtwServiceContext,
  input: {
    readonly question: string;
    readonly transcript: string;
    readonly model?: string;
    readonly projectId?: string | null;
    readonly threadId?: string | null;
  },
): Promise<{ ok: true; answer: string; usage?: BtwUsage } | { ok: false; error: string }> {
  const request: BtwIsolatedAnswerRequest = {
    question: input.question,
    transcript: input.transcript,
    ...(input.model !== undefined ? { model: input.model } : {}),
    toolsDisabled: true,
    systemPrompt: ISOLATED_BTW_SYSTEM_PROMPT,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
  };

  if (ctx.btwIsolatedAnswer !== undefined) {
    try {
      const res = await ctx.btwIsolatedAnswer(request);
      const answer = res.answer.trim();
      if (answer === '')
        return { ok: false, error: 'isolated side question returned empty answer' };
      return {
        ok: true,
        answer,
        ...(res.usage !== undefined ? { usage: res.usage } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  try {
    const providers = coordinatorProviders(
      { db: ctx.db, box: ctx.secretBox },
      ctx.team.id,
      input.projectId ?? null,
      null,
      input.threadId ?? null,
    );
    if (providers === null) {
      return { ok: false, error: 'no_isolated_model_available' };
    }
    const route = providers.summary;
    const binding = providerBinding({ db: ctx.db, box: ctx.secretBox }, ctx.team.id, route);
    const lightweight = createLightweightModels();
    lightweight.useProvider(binding.config, () => binding.resolveKey(), binding.observe);
    const resolvedModel = lightweight.models.getModel(route.provider, route.modelId);
    if (resolvedModel === undefined) {
      return { ok: false, error: `isolated model ${route.provider}/${route.modelId} unavailable` };
    }
    const promptText =
      input.transcript.trim() === ''
        ? `Side question:\n${input.question}`
        : `Conversation snapshot (read-only):\n${input.transcript}\n\nSide question:\n${input.question}`;
    const reply = await lightweight.models.completeSimple(
      resolvedModel,
      {
        systemPrompt: ISOLATED_BTW_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: promptText, timestamp: Date.now() }],
      },
      { reasoning: 'low', timeoutMs: ISOLATED_BTW_TIMEOUT_MS },
    );
    if (reply.stopReason !== 'stop') {
      return {
        ok: false,
        error: `isolated side question ended with ${reply.stopReason}${reply.errorMessage ? `: ${reply.errorMessage}` : ''}`,
      };
    }
    const answer = extractTextBlocks(reply.content).trim();
    if (answer === '') {
      return { ok: false, error: 'isolated side question returned empty answer' };
    }
    const usage = parseUsage(reply.usage);
    return {
      ok: true,
      answer,
      ...(usage !== undefined ? { usage } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export type DispatchWorkerControlFn = (
  sessionId: string,
  payload: MachineOarWorkerControlAction,
  timeoutMs?: number,
) => Promise<MachineOarWorkerControlResultBody>;

export async function askOarSessionBtw(
  ctx: BtwServiceContext,
  sessionId: string,
  input: { readonly question: string; readonly model?: string },
  dispatchControl?: DispatchWorkerControlFn,
): Promise<BtwSideQuestionResponse> {
  const row = ctx.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);

  const canTryNative =
    dispatchControl !== undefined &&
    (row.status === 'active' || row.status === 'warm_idle') &&
    row.machineId !== null &&
    ctx.machineHub.isConnected(row.machineId) &&
    typeof row.runtimeSessionId === 'string' &&
    row.runtimeSessionId.trim() !== '' &&
    runtimeSupportsNativeSideQuestion(row.runtime);

  if (canTryNative) {
    try {
      const controlRes = await dispatchControl(
        sessionId,
        {
          action: 'sideQuestion',
          question: input.question,
          ...(input.model !== undefined ? { model: input.model } : {}),
        },
        45_000,
      );
      const inner = controlRes.result as
        | { kind?: string; answer?: string; usage?: unknown }
        | undefined;
      if (controlRes.ok && inner?.kind === 'ok' && typeof inner.answer === 'string') {
        const usage = parseUsage(inner.usage);
        return {
          ok: true,
          question: input.question,
          answer: inner.answer,
          mode: 'native',
          cacheSafe: true,
          toolsDisabled: true,
          persisted: false,
          runtime: row.runtime,
          ...(usage !== undefined ? { usage } : {}),
        };
      }
    } catch {
      // Fall through to cache-safe isolated read-only call without touching main transcript.
    }
  }

  const transcript = transcriptFromOarRecords(ctx.store.readAll(sessionId));
  const fallback = await runIsolatedZeroToolAnswer(ctx, {
    question: input.question,
    transcript,
    ...(input.model !== undefined ? { model: input.model } : {}),
    projectId: row.projectId,
    threadId: row.parentChiefThreadId,
  });
  if (fallback.ok) {
    return {
      ok: true,
      question: input.question,
      answer: fallback.answer,
      mode: 'isolated_read_only',
      cacheSafe: true,
      toolsDisabled: true,
      persisted: false,
      runtime: row.runtime,
      ...(fallback.usage !== undefined ? { usage: fallback.usage } : {}),
    };
  }
  return {
    ok: false,
    question: input.question,
    error: fallback.error,
    mode: 'isolated_read_only',
    cacheSafe: true,
    toolsDisabled: true,
    persisted: false,
    runtime: row.runtime,
  };
}

export async function askChiefThreadBtw(
  ctx: BtwServiceContext,
  teamId: string,
  threadId: string,
  input: { readonly question: string; readonly model?: string },
): Promise<BtwSideQuestionResponse> {
  const row = ctx.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (row === undefined || row.teamId !== teamId) throw notFound(`chief thread ${threadId}`);

  if (ctx.oarCoordinatorSupervisor?.hasSession(threadId)) {
    const native = await ctx.oarCoordinatorSupervisor.askSideQuestion(
      threadId,
      input.question,
      input.model,
    );
    if (native.kind === 'ok') {
      const usage = parseUsage(native.usage);
      return {
        ok: true,
        question: input.question,
        answer: native.answer,
        mode: 'native',
        cacheSafe: true,
        toolsDisabled: true,
        persisted: false,
        ...(usage !== undefined ? { usage } : {}),
      };
    }
  }

  const rows = ctx.db
    .select({ role: chiefMessage.role, content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .orderBy(asc(chiefMessage.createdAt))
    .all();
  const transcript = transcriptFromMessageRows(rows);
  const fallback = await runIsolatedZeroToolAnswer(ctx, {
    question: input.question,
    transcript,
    ...(input.model !== undefined ? { model: input.model } : {}),
    projectId: row.projectId,
    threadId,
  });
  if (fallback.ok) {
    return {
      ok: true,
      question: input.question,
      answer: fallback.answer,
      mode: 'isolated_read_only',
      cacheSafe: true,
      toolsDisabled: true,
      persisted: false,
      ...(fallback.usage !== undefined ? { usage: fallback.usage } : {}),
    };
  }
  return {
    ok: false,
    question: input.question,
    error: fallback.error,
    mode: 'isolated_read_only',
    cacheSafe: true,
    toolsDisabled: true,
    persisted: false,
  };
}

export async function askTodoBtw(
  ctx: BtwServiceContext,
  todoId: string,
  input: { readonly question: string; readonly model?: string },
  dispatchControl?: DispatchWorkerControlFn,
): Promise<BtwSideQuestionResponse> {
  const row = requireTeamTodo(ctx.db, todoId, ctx.team.id);
  if (row.latestBuildId) {
    const oarSess = ctx.db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.id, row.latestBuildId))
      .get();
    if (oarSess !== undefined) {
      return askOarSessionBtw(ctx, oarSess.id, input, dispatchControl);
    }
  }

  const rows = row.latestBuildId
    ? ctx.db
        .select({ role: messageTable.role, content: messageTable.content })
        .from(messageTable)
        .where(eq(messageTable.conversationId, row.latestBuildId))
        .orderBy(asc(messageTable.createdAt))
        .all()
    : [];
  const header = [row.title, row.spec].filter((part) => part && part.trim() !== '').join(' — ');
  const transcript = transcriptFromMessageRows(rows, header);
  const fallback = await runIsolatedZeroToolAnswer(ctx, {
    question: input.question,
    transcript,
    ...(input.model !== undefined ? { model: input.model } : {}),
    projectId: row.projectId,
  });
  if (fallback.ok) {
    return {
      ok: true,
      question: input.question,
      answer: fallback.answer,
      mode: 'isolated_read_only',
      cacheSafe: true,
      toolsDisabled: true,
      persisted: false,
      ...(fallback.usage !== undefined ? { usage: fallback.usage } : {}),
    };
  }
  return {
    ok: false,
    question: input.question,
    error: fallback.error,
    mode: 'isolated_read_only',
    cacheSafe: true,
    toolsDisabled: true,
    persisted: false,
  };
}
