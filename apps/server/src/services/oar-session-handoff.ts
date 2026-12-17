import {
  accountVendorOfHarnessRuntime,
  canonicalHarnessWireModel,
  type HarnessRuntime,
  oarSessionStatusSchema,
  recordId,
  redactSecrets,
  type SecretBox,
  type StreamRecord,
  type TodoRecord,
  type TopModel,
  thinkingLevelSchema,
  topModelSchema,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { coordinatorProviders } from '../coordinator/credentials.js';
import { providerBinding } from '../coordinator/provider-binding.js';
import type { Db } from '../db/client.js';
import { session, todo } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { saveTaskModel } from './conversation-model-store.js';
import { harnessRuntimeForTeamProvider } from './dispatch-eligibility.js';
import type { TeamStreamHub } from './events.js';
import { fairSectionBudgets, HANDOFF_SECTION_BUDGETS, historyExcerpt } from './handoff-text.js';
import { createLightweightModels, summarizerFor } from './lightweight-model.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import type { OarStreamStore } from './oar-stream-store.js';
import {
  buildOarWorkerEventPlan,
  emitFollowupEpochRestartUserEcho,
  resolveFollowupEpochRestartInTransaction,
  resolveOarWorkerRunner,
} from './oar-worker-dispatch.js';
import { getModelSources } from './providers.js';
import { releaseOarQuotaWaitForHandoff } from './quota-wait.js';
import { profileForStep } from './routing-rules.js';

export const oarHandoffRequestSchema = z.object({
  /** Optional runner retarget (another configured runtime/profile); defaults to the session's runner. */
  machineId: recordId.optional(),
  model: topModelSchema.nullable().optional(),
});
export type OarHandoffRequest = z.infer<typeof oarHandoffRequestSchema>;

export const oarHandoffSummaryKindSchema = z.enum(['compaction_model', 'deterministic']);
export type OarHandoffSummaryKind = z.infer<typeof oarHandoffSummaryKindSchema>;

export const oarHandoffResponseSchema = z.object({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  machineId: recordId,
  status: oarSessionStatusSchema,
  summaryKind: oarHandoffSummaryKindSchema,
  brief: z.string().min(1),
});
export type OarHandoffResponse = z.infer<typeof oarHandoffResponseSchema>;

export interface OarHandoffSummarizerInput {
  teamId: string;
  projectId: string | null;
  goal: string;
  /** Redacted JSONL tail lines (task goal context, recent assistant/tool steps, error lines). */
  tail: string;
  /** `git diff --stat` output of the untouched workspace. */
  diffStat: string;
  /** The rate-limit error line that parked the session. */
  rateLimitLine: string;
}

/**
 * Turns handoff facts into a compact brief. Returns `null` when no compaction
 * model is configured or it declined; the caller then falls back to the
 * deterministic zero-LLM brief. Throwing is always safe: the caller falls back.
 */
export type OarHandoffSummarize = (input: OarHandoffSummarizerInput) => Promise<string | null>;

export interface OarSessionHandoffDeps {
  db: Db;
  store: OarStreamStore;
  machineHub: Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'>;
  secretBox: SecretBox;
  dataDir?: string | undefined;
  teamId: string;
  hub: TeamStreamHub;
  user: UserRecord;
  summarize?: OarHandoffSummarize | undefined;
  logger?: Pick<Logger, 'warn'> | undefined;
}

const TAIL_RECORD_WINDOW = 40;
const TAIL_LINE_MAX_CHARS = 300;
const TAIL_TOTAL_MAX_CHARS = 4_000;
export const HANDOFF_BRIEF_MAX_CHARS = 20_000;
const HANDOFF_SUMMARIZE_TIMEOUT_MS = 30_000;

export interface HandoffFacts {
  goal: string;
  stepLines: string[];
  diffStat: string;
  rateLimitLine: string;
}

/** Fixed prose around the four data sections of the deterministic brief. */
const HANDOFF_BRIEF_SCAFFOLD_CHARS =
  [
    'You are resuming an existing task in this exact workspace. The previous run was parked by provider rate limiting.',
    'Task goal: ',
    'Recent progress (append-only stream tail):',
    'Workspace changes so far (`git diff --stat`):',
    'Why the previous run stopped: ',
    'Continue the task from here. Do not redo completed steps; report any new rate limit honestly.',
  ].reduce((sum, text) => sum + text.length, 0) + 32;

function payloadText(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const candidate = (payload as Record<string, unknown>).text;
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate : null;
}

function clip(text: string, max = TAIL_LINE_MAX_CHARS): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function stepLineOf(record: StreamRecord): string | null {
  const payload = record.payload;
  switch (record.kind) {
    case 'user': {
      const text = payloadText(payload);
      return text === null ? null : clip(`user: ${text}`);
    }
    case 'assistant': {
      const text = payloadText(payload);
      return text === null ? null : clip(`assistant: ${text}`);
    }
    case 'tool': {
      if (typeof payload !== 'object' || payload === null) return null;
      const entry = payload as Record<string, unknown>;
      const name =
        typeof entry.name === 'string'
          ? entry.name
          : typeof entry.type === 'string'
            ? entry.type
            : 'tool';
      const text = payloadText(payload) ?? (typeof entry.summary === 'string' ? entry.summary : '');
      return clip(`tool ${name}${text === '' ? '' : `: ${text}`}`);
    }
    case 'question':
    case 'approval': {
      const text = payloadText(payload);
      return text === null ? null : clip(`${record.kind}: ${text}`);
    }
    case 'error': {
      if (typeof payload !== 'object' || payload === null) return null;
      const entry = payload as Record<string, unknown>;
      return clip(
        `error: ${String(entry.failure ?? entry.event ?? 'error')}: ${String(entry.reason ?? '')}`,
      );
    }
    default:
      return null;
  }
}

async function collectHandoffFacts(
  deps: Pick<OarSessionHandoffDeps, 'db' | 'store'>,
  input: {
    sessionId: string;
  },
): Promise<HandoffFacts> {
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  const records = deps.store.readAll(input.sessionId);
  const firstUser = records.find((record) => record.kind === 'user');
  const goal = clip(
    metadata?.prompt ?? payloadText(firstUser?.payload) ?? '(no goal recorded)',
    500,
  );
  const stepLines: string[] = [];
  let budget = TAIL_TOTAL_MAX_CHARS;
  for (const record of records.slice(-TAIL_RECORD_WINDOW)) {
    const line = stepLineOf(record);
    if (line === null || budget <= 0) continue;
    const clipped = line.length > budget ? `${line.slice(0, budget - 1)}…` : line;
    stepLines.push(clipped);
    budget -= clipped.length + 1;
  }
  const diffStat = '(diff unavailable: the worktree lives on the runner)';
  const lastError = [...records].reverse().find((record) => record.kind === 'error');
  const rateLimitLine = clip(
    typeof lastError?.payload === 'object' && lastError.payload !== null
      ? `rate limited: ${String((lastError.payload as Record<string, unknown>).reason ?? '')}`
      : 'rate limited (error line unavailable)',
  );
  return {
    goal,
    stepLines,
    diffStat,
    rateLimitLine,
  };
}

/**
 * Deterministic zero-LLM handoff brief: task goal + recent steps + workspace
 * diff + the rate-limit error line. Always available, so handoff works even
 * when no compaction model responds.
 */
export function deterministicHandoffBrief(facts: HandoffFacts): string {
  const [goalBudget, stepsBudget, diffBudget, errorBudget] = fairSectionBudgets(
    HANDOFF_SECTION_BUDGETS,
    HANDOFF_BRIEF_MAX_CHARS - HANDOFF_BRIEF_SCAFFOLD_CHARS,
  );
  const goal = historyExcerpt(facts.goal, goalBudget ?? 0, 'goal clipped');
  const diffStat = historyExcerpt(facts.diffStat, diffBudget ?? 0, 'git diff --stat clipped');
  const rateLimitLine = historyExcerpt(facts.rateLimitLine, errorBudget ?? 0, 'error clipped');
  const stepLines: string[] = [];
  let remaining = stepsBudget ?? 0;
  for (const line of [...facts.stepLines].reverse()) {
    if (remaining <= 0) break;
    const clipped = historyExcerpt(line, remaining, 'step clipped');
    stepLines.unshift(`- ${clipped}`);
    remaining -= clipped.length + 1;
  }
  const lines = [
    'You are resuming an existing task in this exact workspace. The previous run was parked by provider rate limiting.',
    '',
    `Task goal: ${goal}`,
    '',
    'Recent progress (append-only stream tail):',
    ...(stepLines.length > 0 ? stepLines : ['- (no prior steps recorded)']),
    '',
    'Workspace changes so far (`git diff --stat`):',
    diffStat,
    '',
    `Why the previous run stopped: ${rateLimitLine}`,
    '',
    'Continue the task from here. Do not redo completed steps; report any new rate limit honestly.',
  ];
  return String(redactSecrets(lines.join('\n')).value).slice(0, HANDOFF_BRIEF_MAX_CHARS);
}

function handoffSummarizePrompt(input: OarHandoffSummarizerInput): string {
  return [
    'Write a compact handoff brief (under 400 words) that lets another run continue this task in the same workspace.',
    'Cover: the task goal, what has been done, the current workspace changes, and why the previous run stopped.',
    'Never include secrets, tokens, or credentials; the input is already redacted, keep it that way.',
    '',
    `Task goal: ${input.goal}`,
    '',
    'Recent stream tail:',
    input.tail,
    '',
    'Workspace `git diff --stat`:',
    input.diffStat,
    '',
    `Rate limit that parked the run: ${input.rateLimitLine}`,
  ].join('\n');
}

/**
 * Real handoff summarizer over the Coordinator's configured lightweight
 * compaction model (explicit `compaction` routing rule, falling back to the
 * coordinator route). Returns `null` when no compaction model is available so
 * the caller falls back to the deterministic brief.
 */
export function coordinatorHandoffSummarizer(deps: {
  db: Db;
  box: SecretBox;
}): OarHandoffSummarize {
  return async (input) => {
    const providers = coordinatorProviders(deps, input.teamId, input.projectId);
    if (providers === null) return null;
    const route = providers.summary;
    const binding = providerBinding(deps, input.teamId, route);
    const models = createLightweightModels();
    const keys = new Set<string>();
    models.useProvider(
      binding.config,
      async () => {
        const key = await binding.resolveKey();
        if (key) keys.add(key);
        return key;
      },
      binding.observe,
    );
    const thinkingLevel = thinkingLevelSchema.safeParse(route.thinkingLevel);
    const summarize = summarizerFor(
      models.models,
      {
        provider: route.provider,
        modelId: route.modelId,
        ...(thinkingLevel.success
          ? { thinkingLevel: thinkingLevel.data }
          : { thinkingLevel: null }),
      },
      {
        stage: 'oar-handoff',
        timeoutMs: HANDOFF_SUMMARIZE_TIMEOUT_MS,
        scrub: (message) => {
          let result = message;
          for (const key of keys) result = result.split(key).join('[redacted]');
          return result;
        },
      },
    );
    const raw = await summarize(handoffSummarizePrompt(input));
    return raw.trim() === '' ? null : raw;
  };
}

function linkedProjectId(db: Db, sessionId: string): string | null {
  return (
    db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(eq(todo.latestBuildId, sessionId))
      .get()?.projectId ?? null
  );
}

function requireOfferedHandoffModel(db: Db, teamId: string, model: TopModel): void {
  const offered = getModelSources({ db }, teamId).sources.some(
    (source) =>
      (source.provider ?? source.runtime) === model.provider &&
      source.runnable === true &&
      source.auth?.state !== 'not-logged-in' &&
      source.models.some(
        (m) => m.id === model.modelId && m.liveness !== 'dead' && m.updateRequired === undefined,
      ),
  );
  if (!offered) {
    throw new HttpError(
      400,
      `model ${model.provider}/${model.modelId} is not offered by a connected model source`,
    );
  }
}

function handoffEffortOf(
  runtime: HarnessRuntime,
  thinkingLevel?: string | null,
): string | undefined {
  const trimmed = thinkingLevel?.trim();
  if (!trimmed) return undefined;
  if (runtime === 'devin' && trimmed === 'off') return 'none';
  return trimmed;
}

function selectHandoffRunner(
  deps: OarSessionHandoffDeps,
  requestedMachineId: string | undefined,
  currentMachineId: string | null,
  targetRuntime: HarnessRuntime,
  runtimeChanged: boolean,
) {
  if (requestedMachineId !== undefined) {
    return resolveOarWorkerRunner(
      deps,
      requestedMachineId,
      runtimeChanged ? { runtime: targetRuntime } : undefined,
    );
  }
  if (currentMachineId !== null) {
    if (!runtimeChanged) {
      return resolveOarWorkerRunner(deps, currentMachineId);
    }
    try {
      return resolveOarWorkerRunner(deps, currentMachineId, { runtime: targetRuntime });
    } catch {
      return resolveOarWorkerRunner(deps, undefined, { runtime: targetRuntime });
    }
  }
  return resolveOarWorkerRunner(deps, undefined, { runtime: targetRuntime });
}

/**
 * Owner-triggered Workspace Handoff for a `rate_limited` worker session
 * (Owner Decision 15). The workspace directory stays untouched on disk; a
 * compact brief is built from the session JSONL tail + `git diff --stat`
 * (compaction model when configured, deterministic fallback otherwise), and
 * the run resumes under an incremented `runEpoch` on the same `sessionId`
 * JSONL and SQLite row.
 */
export async function handoffOarSession(
  deps: OarSessionHandoffDeps,
  input: { sessionId: string; machineId?: string; model?: TopModel | null },
): Promise<OarHandoffResponse> {
  const row = deps.db.select().from(session).where(eq(session.id, input.sessionId)).all()[0];
  if (!row || row.teamId !== deps.teamId) throw notFound(`OAR session ${input.sessionId}`);
  if (row.kind !== 'worker')
    throw new HttpError(409, 'Only worker sessions support workspace handoff.');
  if (row.status !== 'rate_limited')
    throw new HttpError(
      409,
      `Handoff requires a rate_limited session; this session is ${row.status}.`,
    );
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  const recordedWorkspace = metadata?.workspace;
  const linkedTodoRow = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, deps.teamId)))
    .get();
  if (input.model !== undefined && input.model !== null) {
    requireOfferedHandoffModel(deps.db, deps.teamId, input.model);
  }
  const effectiveModelChoice =
    input.model !== undefined
      ? input.model
      : (linkedTodoRow?.routeOverride?.model ?? metadata?.modelChoice ?? null);
  const defaultProfile =
    input.model === null
      ? profileForStep(
          deps.db,
          {
            teamId: deps.teamId,
            projectId:
              linkedTodoRow?.projectId ??
              linkedProjectId(deps.db, input.sessionId) ??
              metadata?.projectId ??
              recordedWorkspace?.projectId ??
              null,
            routeOverride: null,
          },
          'session',
        )
      : null;
  const targetRuntime: HarnessRuntime =
    effectiveModelChoice !== null
      ? harnessRuntimeForTeamProvider(deps.db, deps.teamId, effectiveModelChoice.provider)
      : defaultProfile !== null
        ? harnessRuntimeForTeamProvider(deps.db, deps.teamId, defaultProfile.provider)
        : row.runtime;
  const runtimeChanged =
    targetRuntime !== row.runtime || input.model !== undefined || effectiveModelChoice !== null;
  const targetWireModel =
    effectiveModelChoice !== null
      ? canonicalHarnessWireModel(
          targetRuntime,
          effectiveModelChoice.modelId,
          effectiveModelChoice.provider,
        )
      : defaultProfile !== null && defaultProfile.modelId !== null
        ? canonicalHarnessWireModel(targetRuntime, defaultProfile.modelId, defaultProfile.provider)
        : metadata?.model;
  const targetEffort = handoffEffortOf(
    targetRuntime,
    effectiveModelChoice?.thinkingLevel ?? defaultProfile?.thinkingLevel ?? null,
  );
  const runner = selectHandoffRunner(
    deps,
    input.machineId,
    row.machineId,
    targetRuntime,
    runtimeChanged,
  );
  const targetVendor = accountVendorOfHarnessRuntime(targetRuntime);
  const targetAccountId = runtimeChanged
    ? targetVendor !== null
      ? (runner.capabilities?.accounts?.[targetVendor]?.activeAccountId ?? undefined)
      : undefined
    : metadata?.accountId;
  const facts = await collectHandoffFacts(deps, {
    sessionId: input.sessionId,
  });
  const projectId =
    linkedTodoRow?.projectId ??
    linkedProjectId(deps.db, input.sessionId) ??
    metadata?.projectId ??
    recordedWorkspace?.projectId ??
    null;
  const summarizeInput: OarHandoffSummarizerInput = {
    teamId: deps.teamId,
    projectId,
    goal: facts.goal,
    tail: facts.stepLines.join('\n') || '(no prior steps recorded)',
    diffStat: facts.diffStat,
    rateLimitLine: facts.rateLimitLine,
  };
  let summaryKind: OarHandoffSummaryKind = 'deterministic';
  let brief: string | null = null;
  if (deps.summarize !== undefined) {
    try {
      const summarized = await deps.summarize(summarizeInput);
      const cleaned =
        summarized === null
          ? null
          : String(redactSecrets(summarized).value).trim().slice(0, HANDOFF_BRIEF_MAX_CHARS);
      if (cleaned !== null && cleaned !== '') {
        brief = cleaned;
        summaryKind = 'compaction_model';
      }
    } catch (error) {
      deps.logger?.warn(
        { component: 'oar-session-handoff', event: 'compaction_summary_failed', err: error },
        'OAR handoff compaction summary failed; using the deterministic fallback',
      );
    }
  }
  if (brief === null) brief = deterministicHandoffBrief(facts);

  const nextEpoch = row.runEpoch + 1;
  const committed = deps.db.transaction(
    () => {
      const claimed = deps.db
        .update(session)
        .set({
          runtime: targetRuntime,
          status: 'opening',
          runEpoch: nextEpoch,
          machineId: runner.id,
          runtimeSessionId: null,
          closedAt: null,
          updatedAt: nowMs(),
        })
        .where(
          and(
            eq(session.id, input.sessionId),
            eq(session.status, 'rate_limited'),
            eq(session.runEpoch, row.runEpoch),
          ),
        )
        .run();
      if (claimed.changes !== 1) {
        throw new HttpError(409, 'OAR session is no longer rate_limited; handoff aborted.');
      }
      const freshTodo =
        linkedTodoRow === undefined
          ? undefined
          : deps.db
              .select()
              .from(todo)
              .where(and(eq(todo.id, linkedTodoRow.id), eq(todo.teamId, deps.teamId)))
              .get();
      if (input.model !== undefined && freshTodo !== undefined) {
        saveTaskModel(deps.db, freshTodo, input.model);
      }
      if (freshTodo !== undefined && freshTodo.phase !== 'building') {
        const ts = nowMs();
        deps.db
          .update(todo)
          .set({ phase: 'building', phaseAt: ts, v: sql`${todo.v} + 1` })
          .where(eq(todo.id, freshTodo.id))
          .run();
      }
      const epochRestart = resolveFollowupEpochRestartInTransaction(deps, {
        sessionId: input.sessionId,
        fromEpoch: row.runEpoch,
        nextEpoch,
      });
      const eventPlan = buildOarWorkerEventPlan(deps, {
        sessionId: input.sessionId,
        runtime: targetRuntime,
        prompt: epochRestart?.prompt ?? brief,
        runEpoch: nextEpoch,
        clientMessageId:
          epochRestart?.clientMessageId ?? `oar-handoff-${input.sessionId}-${nextEpoch}`,
        projectId,
        ...(targetWireModel !== undefined ? { model: targetWireModel } : {}),
        ...(targetEffort !== undefined ? { effort: targetEffort } : {}),
        ...(targetAccountId !== undefined ? { accountId: targetAccountId } : {}),
        ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
      });
      releaseOarQuotaWaitForHandoff(
        { db: deps.db, hub: deps.hub, user: deps.user },
        input.sessionId,
      );
      return { epochRestart, eventPlan };
    },
    { behavior: 'immediate' },
  );
  emitFollowupEpochRestartUserEcho(deps, {
    sessionId: input.sessionId,
    runEpoch: row.runEpoch,
    restart: committed.epochRestart,
  });
  committed.eventPlan.recordMetadata();
  const afterMeta = deps.store.readSessionMetadata(input.sessionId);
  deps.store.writeSessionMetadata(input.sessionId, {
    ...(afterMeta ?? {}),
    ...(metadata?.prompt !== undefined ? { prompt: metadata.prompt } : {}),
    modelChoice: effectiveModelChoice,
    pendingModelSwitchEpoch: undefined,
  });
  if (linkedTodoRow !== undefined) {
    const refreshedTodo = deps.db.select().from(todo).where(eq(todo.id, linkedTodoRow.id)).get();
    if (refreshedTodo !== undefined) {
      deps.hub.publishTodoDoc(deps.teamId, refreshedTodo as unknown as TodoRecord);
    }
  }
  deps.machineHub.sendToMachine(runner.id, committed.eventPlan.event);
  deps.hub.publish(deps.teamId, () => ({ type: 'session.updated' }));
  return oarHandoffResponseSchema.parse({
    sessionId: input.sessionId,
    runEpoch: nextEpoch,
    machineId: runner.id,
    status: 'opening',
    summaryKind,
    brief,
  });
}
