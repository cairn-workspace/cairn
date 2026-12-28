import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  fenceIssueText,
  type HarnessRuntime,
  isIssueSourcedTask,
  type OarHandoffTargetsResponse,
  oarSessionStatusSchema,
  type RequiredCapabilities,
  recordId,
  redactSecrets,
  renderForwardedWorkerPrompt,
  type SecretBox,
  SSE_EVENT_TYPES,
  type StreamRecord,
  type TopModel,
  thinkingLevelSchema,
  topModelSchema,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { machine, session, team, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { requireOfferedModel } from '../conversations/conversation-model.js';
import { saveTaskModel } from '../conversations/conversation-model-store.js';
import { coordinatorProviders } from '../coordinator/credentials.js';
import {
  fairSectionBudgets,
  HANDOFF_SECTION_BUDGETS,
  historyExcerpt,
} from '../coordinator/handoff-text.js';
import { providerBinding } from '../coordinator/provider-binding.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { createLightweightModels, summarizerFor } from '../providers/lightweight-model.js';
import { releaseOarQuotaWaitForHandoff } from '../providers/quota-wait.js';
import type { TeamStreamHub } from '../system/events.js';
import { getTodo } from '../tasks/todo-read.js';
import { appendTaskDecisionsOnce } from './dispatch-request-lineage.js';
import type { OarSessionStreamMetadata, OarStreamStore } from './oar-stream-store.js';
import {
  buildOarWorkerEventPlan,
  emitFollowupEpochRestartUserEcho,
  isRunnerEligibleForDispatch,
  pickedWorkerModel,
  resolveFollowupEpochRestartInTransaction,
  resolveOarWorkerRunner,
  sessionWorkspaceOnRunner,
  workerAccountOnRunner,
  workerRunModel,
} from './oar-worker-dispatch.js';
import { isSupersededWorkerSession } from './superseded-session.js';

export const oarHandoffRequestSchema = z.object({
  /** Optional runner retarget (another configured runtime/profile); defaults to the session's runner. */
  machineId: recordId.optional(),
  accountId: z.string().min(1).max(64).optional(),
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
  const entry = payload as Record<string, unknown>;
  for (const candidate of [entry.text, entry.input]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return null;
}

function mergeAdjacentAssistantRecords(records: readonly StreamRecord[]): StreamRecord[] {
  const merged: StreamRecord[] = [];
  for (const record of records) {
    const prev = merged.at(-1);
    if (record.kind === 'assistant' && prev?.kind === 'assistant') {
      const prevPayload = prev.payload;
      const nextPayload = record.payload;
      const prevText =
        typeof prevPayload === 'object' &&
        prevPayload !== null &&
        typeof (prevPayload as Record<string, unknown>).text === 'string'
          ? ((prevPayload as Record<string, unknown>).text as string)
          : null;
      const nextText =
        typeof nextPayload === 'object' &&
        nextPayload !== null &&
        typeof (nextPayload as Record<string, unknown>).text === 'string'
          ? ((nextPayload as Record<string, unknown>).text as string)
          : null;
      if (prevText !== null && nextText !== null) {
        merged[merged.length - 1] = {
          ...prev,
          payload: { ...(prevPayload as Record<string, unknown>), text: prevText + nextText },
        };
        continue;
      }
    }
    merged.push(record);
  }
  return merged;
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
    linkedTodoRow?: TodoRow | undefined;
  },
): Promise<HandoffFacts> {
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  const records = deps.store.readAll(input.sessionId);
  const firstUser = records.find((record) => record.kind === 'user');
  const linkedTodoRow = input.linkedTodoRow;
  const todoFallbackGoal =
    linkedTodoRow?.request != null
      ? renderForwardedWorkerPrompt(linkedTodoRow.request)
      : linkedTodoRow?.spec?.trim()
        ? isIssueSourcedTask(linkedTodoRow)
          ? fenceIssueText(linkedTodoRow.sourceRef, linkedTodoRow.spec)
          : linkedTodoRow.spec.trim()
        : undefined;
  let rawGoal =
    metadata?.prompt?.trim() ||
    todoFallbackGoal ||
    payloadText(firstUser?.payload)?.trim() ||
    '(no goal recorded)';
  if (linkedTodoRow !== undefined) {
    rawGoal = appendTaskDecisionsOnce(rawGoal, linkedTodoRow.decisions);
  }
  const goal = historyExcerpt(rawGoal, 6_000, 'goal clipped');
  const stepLines: string[] = [];
  let budget = TAIL_TOTAL_MAX_CHARS;
  for (const record of mergeAdjacentAssistantRecords(records).slice(-TAIL_RECORD_WINDOW)) {
    const line = stepLineOf(record);
    if (line === null || budget <= 0) continue;
    const clipped = line.length > budget ? `${line.slice(0, budget - 1)}…` : line;
    stepLines.push(clipped);
    budget -= clipped.length + 1;
  }
  let diffStat = '(diff unavailable: the worktree lives on the runner)';
  const localPath =
    metadata?.workspace?.repoKind === 'local' ? metadata.workspace.localPath : undefined;
  if (localPath !== undefined && existsSync(localPath)) {
    try {
      const out = execFileSync('git', ['diff', '--stat'], {
        cwd: localPath,
        encoding: 'utf8',
        timeout: 2_000,
      }).trim();
      if (out !== '') diffStat = out;
    } catch {}
  }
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

function selectHandoffRunner(
  deps: OarSessionHandoffDeps,
  row: SessionRow,
  projectId: string | null,
  targetRuntime: HarnessRuntime,
  wireModel: string | undefined,
  requiredCapabilities: RequiredCapabilities | null,
  runtimeChanged: boolean,
  explicitAccountId?: string,
  allowCurrentRateLimitedFallback = false,
) {
  const placesWorkspace = (runner: typeof machine.$inferSelect) =>
    sessionWorkspaceOnRunner(deps, row, projectId, runner.id) !== 'unreachable';
  if (row.machineId !== null) {
    try {
      return resolveOarWorkerRunner(deps, row.machineId, {
        runtime: targetRuntime,
        model: wireModel,
        requiredCapabilities,
        ...(explicitAccountId !== undefined ? { explicitAccountId } : {}),
      });
    } catch {
      try {
        return resolveOarWorkerRunner(deps, undefined, {
          runtime: targetRuntime,
          model: wireModel,
          requiredCapabilities,
          placesWorkspace,
        });
      } catch (fallbackError) {
        if (allowCurrentRateLimitedFallback && !runtimeChanged && explicitAccountId === undefined) {
          return resolveOarWorkerRunner(deps, row.machineId, { requiredCapabilities });
        }
        throw fallbackError;
      }
    }
  }
  return resolveOarWorkerRunner(deps, undefined, {
    runtime: targetRuntime,
    model: wireModel,
    requiredCapabilities,
    placesWorkspace,
  });
}

type SessionRow = typeof session.$inferSelect;

function repinTask(deps: OarSessionHandoffDeps, todoId: string, machineId: string): void {
  const current = deps.db.select().from(todo).where(eq(todo.id, todoId)).get();
  if (current === undefined) return;
  deps.db
    .update(todo)
    .set({
      routeOverride: { ...(current.routeOverride ?? {}), machineId },
      v: sql`${todo.v} + 1`,
    })
    .where(eq(todo.id, todoId))
    .run();
}

type TodoRow = typeof todo.$inferSelect;

interface HandoffRoute {
  runtime: HarnessRuntime;
  runtimeChanged: boolean;
  modelChoice: TopModel | null | undefined;
  wireModel: string | undefined;
  effort: string | undefined;
}

function handoffRoute(
  deps: OarSessionHandoffDeps,
  row: SessionRow,
  metadata: OarSessionStreamMetadata | null,
  linkedTodoRow: TodoRow | undefined,
  model: TopModel | null | undefined,
): HandoffRoute {
  const picked = model !== undefined ? model : pickedWorkerModel(linkedTodoRow, metadata);
  const run = workerRunModel(deps.db, deps.teamId, row.runtime, picked, metadata?.model);
  return {
    runtime: run.runtime,
    runtimeChanged: run.runtime !== row.runtime || model !== undefined || run.choice !== null,
    modelChoice: picked,
    wireModel: run.model,
    effort: run.effort,
  };
}

function teamSession(deps: OarSessionHandoffDeps, sessionId: string): SessionRow {
  const row = deps.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (!row || row.teamId !== deps.teamId) throw notFound(`OAR session ${sessionId}`);
  return row;
}

function linkedTodoOf(
  deps: Pick<OarSessionHandoffDeps, 'db' | 'teamId'>,
  sessionId: string,
): TodoRow | undefined {
  return deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, deps.teamId)))
    .get();
}

function sessionProjectId(
  deps: Pick<OarSessionHandoffDeps, 'db' | 'teamId'>,
  sessionId: string,
  metadata: OarSessionStreamMetadata | null,
  linkedTodoRow: TodoRow | undefined,
): string | null {
  return (
    linkedTodoRow?.projectId ??
    linkedProjectId(deps.db, sessionId) ??
    metadata?.projectId ??
    metadata?.workspace?.projectId ??
    null
  );
}

export async function oarHandoffTargets(
  deps: OarSessionHandoffDeps,
  sessionId: string,
): Promise<OarHandoffTargetsResponse['targets']> {
  const row = teamSession(deps, sessionId);
  if (row.kind !== 'worker' || row.status !== 'rate_limited') return [];
  const metadata = deps.store.readSessionMetadata(sessionId);
  const linkedTodoRow = linkedTodoOf(deps, sessionId);
  const route = handoffRoute(deps, row, metadata, linkedTodoRow, undefined);
  const projectId = sessionProjectId(deps, sessionId, metadata, linkedTodoRow);
  const defaultMachineId =
    deps.db.select({ id: team.defaultMachineId }).from(team).where(eq(team.id, deps.teamId)).get()
      ?.id ?? null;
  return deps.db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)))
    .all()
    .filter(
      (runner) =>
        runner.id !== row.machineId &&
        isRunnerEligibleForDispatch(deps, runner, {
          runtime: route.runtime,
          model: route.wireModel,
          requiredCapabilities: linkedTodoRow?.routeOverride?.requiredCapabilities ?? null,
        }) &&
        sessionWorkspaceOnRunner(deps, row, projectId, runner.id) !== 'unreachable',
    )
    .map((runner) => ({ machineId: runner.id, name: machineRowDisplayName(runner) }))
    .sort(
      (a, b) =>
        Number(b.machineId === defaultMachineId) - Number(a.machineId === defaultMachineId) ||
        a.name.localeCompare(b.name),
    );
}

/**
 * Owner-triggered Workspace Handoff for a `rate_limited` worker session
 * (Owner Decision 15). The workspace directory stays untouched on disk; a
 * compact brief is built from the session JSONL tail + `git diff --stat`
 * (compaction model when configured, deterministic fallback otherwise), and
 * the run resumes under an incremented `runEpoch` on the same `sessionId`
 * JSONL and SQLite row.
 */
export async function buildWorkerHandoffContinuationBrief(
  deps: Pick<OarSessionHandoffDeps, 'db' | 'store' | 'teamId' | 'summarize' | 'logger'>,
  input: { readonly sessionId: string; readonly linkedTodoRow?: TodoRow | undefined },
): Promise<{
  readonly brief: string;
  readonly summaryKind: OarHandoffSummaryKind;
  readonly diffStat: string;
}> {
  const linkedTodoRow = input.linkedTodoRow ?? linkedTodoOf(deps, input.sessionId);
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  const projectId = sessionProjectId(deps, input.sessionId, metadata, linkedTodoRow);
  const facts = await collectHandoffFacts(deps, {
    sessionId: input.sessionId,
    linkedTodoRow,
  });
  let summaryKind: OarHandoffSummaryKind = 'deterministic';
  let brief: string | null = null;
  if (deps.summarize !== undefined) {
    try {
      const summarized = await deps.summarize({
        teamId: deps.teamId,
        projectId,
        goal: facts.goal,
        tail: facts.stepLines.join('\n') || '(no prior steps recorded)',
        diffStat: facts.diffStat,
        rateLimitLine: facts.rateLimitLine,
      });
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
  return { brief, summaryKind, diffStat: facts.diffStat };
}

export async function handoffOarSession(
  deps: OarSessionHandoffDeps,
  input: { sessionId: string; machineId?: string; accountId?: string; model?: TopModel | null },
): Promise<OarHandoffResponse> {
  const row = teamSession(deps, input.sessionId);
  if (row.kind !== 'worker')
    throw new HttpError(409, 'Only worker sessions support workspace handoff.');
  if (row.status !== 'rate_limited')
    throw new HttpError(
      409,
      `Handoff requires a rate_limited session; this session is ${row.status}.`,
    );
  const replacedMessage = 'A newer run of this task replaced this session; handoff aborted.';
  if (isSupersededWorkerSession(deps.db, input.sessionId))
    throw new HttpError(409, replacedMessage);
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  const linkedTodoRow = linkedTodoOf(deps, input.sessionId);
  if (input.model !== undefined && input.model !== null) {
    requireOfferedModel(deps.db, deps.teamId, input.model);
  }
  const route = handoffRoute(deps, row, metadata, linkedTodoRow, input.model);
  const projectId = sessionProjectId(deps, input.sessionId, metadata, linkedTodoRow);
  const requiredCapabilities = linkedTodoRow?.routeOverride?.requiredCapabilities ?? null;
  const runner =
    input.machineId !== undefined
      ? resolveOarWorkerRunner(deps, input.machineId, {
          runtime: route.runtime,
          model: route.wireModel,
          requiredCapabilities,
          ...(input.accountId !== undefined ? { explicitAccountId: input.accountId } : {}),
        })
      : selectHandoffRunner(
          deps,
          row,
          projectId,
          route.runtime,
          route.wireModel,
          requiredCapabilities,
          route.runtimeChanged,
          input.accountId,
          input.model === undefined,
        );
  const movesRunner = runner.id !== row.machineId;
  if (movesRunner && sessionWorkspaceOnRunner(deps, row, projectId, runner.id) === 'unreachable') {
    throw new HttpError(
      409,
      `The work of OAR session ${input.sessionId} cannot reach runner "${machineRowDisplayName(runner)}".`,
      'handoff_work_stays',
    );
  }
  const targetAccountId =
    input.accountId !== undefined
      ? input.accountId
      : movesRunner || route.runtimeChanged
        ? workerAccountOnRunner(deps, runner, route.runtime, route.wireModel)
        : metadata?.accountId;
  const facts = await collectHandoffFacts(deps, {
    sessionId: input.sessionId,
    linkedTodoRow,
  });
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
        if (facts.goal !== '(no goal recorded)') {
          const redactedGoal = String(redactSecrets(facts.goal).value).trim();
          if (redactedGoal !== '' && !cleaned.includes(redactedGoal)) {
            const header = 'Original task request:\n';
            const divider = `\n\nHandoff summary:\n${cleaned}`;
            const goalBudget = HANDOFF_BRIEF_MAX_CHARS - header.length - divider.length;
            const boundedGoal =
              goalBudget > 0 ? historyExcerpt(redactedGoal, goalBudget, 'goal clipped') : '';
            brief = (boundedGoal === '' ? cleaned : `${header}${boundedGoal}${divider}`).slice(
              0,
              HANDOFF_BRIEF_MAX_CHARS,
            );
          } else {
            brief = cleaned;
          }
        } else {
          brief = cleaned;
        }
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
          runtime: route.runtime,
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
      if (isSupersededWorkerSession(deps.db, input.sessionId)) {
        throw new HttpError(409, replacedMessage);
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
      if (movesRunner && freshTodo?.routeOverride?.machineId !== undefined) {
        repinTask(deps, freshTodo.id, runner.id);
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
      const handoffPrompt =
        epochRestart === undefined
          ? brief
          : epochRestart.ship !== undefined
            ? epochRestart.prompt
            : brief.includes(epochRestart.prompt)
              ? brief
              : `${brief}\n\n[Queued follow-up to address now]\n${epochRestart.prompt}`;
      const eventPlan = buildOarWorkerEventPlan(deps, {
        sessionId: input.sessionId,
        runtime: route.runtime,
        prompt: handoffPrompt,
        runEpoch: nextEpoch,
        clientMessageId:
          epochRestart?.clientMessageId ?? `oar-handoff-${input.sessionId}-${nextEpoch}`,
        projectId,
        runner: { id: runner.id, name: machineRowDisplayName(runner) },
        ...(route.wireModel !== undefined ? { model: route.wireModel } : {}),
        ...(route.effort !== undefined ? { effort: route.effort } : {}),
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
    ...(route.modelChoice !== undefined ? { modelChoice: route.modelChoice } : {}),
    pendingModelSwitchEpoch: undefined,
  });
  if (linkedTodoRow !== undefined) {
    const refreshedTodo = getTodo({ db: deps.db }, linkedTodoRow.id);
    if (refreshedTodo !== null) {
      deps.hub.publishTodoDoc(deps.teamId, refreshedTodo);
    }
  }
  deps.machineHub.sendToMachine(runner.id, committed.eventPlan.event);
  deps.hub.publish(deps.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  return oarHandoffResponseSchema.parse({
    sessionId: input.sessionId,
    runEpoch: nextEpoch,
    machineId: runner.id,
    status: 'opening',
    summaryKind,
    brief,
  });
}
