import {
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
  type InputOrigin,
  type OarHandoffTargetsResponse,
  oarSessionStatusSchema,
  parseStoredCapabilities,
  type RequiredCapabilities,
  recordId,
  type SecretBox,
  SSE_EVENT_TYPES,
  SYSTEM_INPUT,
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
import { composeRoleHandoffBrief } from '../conversations/role-compaction.js';
import { coordinatorProviders } from '../coordinator/credentials.js';
import { providerBinding } from '../coordinator/provider-binding.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { createLightweightModels, summarizerFor } from '../providers/lightweight-model.js';
import { releaseOarQuotaWaitForHandoff } from '../providers/quota-wait.js';
import type { TeamStreamHub } from '../system/events.js';
import { getTodo } from '../tasks/todo-read.js';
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

export const oarHandoffSummaryKindSchema = z.enum(['native', 'deterministic']);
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
  targetAccountId?: string | undefined;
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

import {
  collectHandoffFacts,
  deterministicHandoffBrief,
  HANDOFF_BRIEF_MAX_CHARS,
  type HandoffFacts,
} from './oar-handoff-facts.js';

export { deterministicHandoffBrief, HANDOFF_BRIEF_MAX_CHARS, type HandoffFacts };

const HANDOFF_SUMMARIZE_TIMEOUT_MS = 30_000;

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
type HandoffEpochRestart = NonNullable<ReturnType<typeof resolveFollowupEpochRestartInTransaction>>;

/**
 * Compose the next-epoch prompt and origin shared by manual handoff and automatic account switch.
 * Only a pure system Brief (no queued owner follow-up) carries `SYSTEM_INPUT.quotaSwitched`, so the
 * runtime adapter may shorten it only on a true native direct resume without ever eating owner input.
 * `verbatim` replays a durable automatic-switch follow-up unchanged under its own clientMessageId;
 * `append_brief` keeps manual handoff's Brief + [Queued follow-up] framing.
 */
export function composeHandoffPromptWithOrigin(
  brief: string,
  epochRestart: HandoffEpochRestart | undefined,
  followupMode: 'verbatim' | 'append_brief',
): { readonly prompt: string; readonly promptOrigin: InputOrigin | undefined } {
  if (epochRestart === undefined) {
    return { prompt: brief, promptOrigin: SYSTEM_INPUT.quotaSwitched };
  }
  if (followupMode === 'verbatim' || epochRestart.ship !== undefined) {
    return { prompt: epochRestart.prompt, promptOrigin: undefined };
  }
  const prompt = brief.includes(epochRestart.prompt)
    ? brief
    : `${brief}\n\n[Queued follow-up to address now]\n${epochRestart.prompt}`;
  return { prompt, promptOrigin: undefined };
}

interface AssembleHandoffBriefArgs {
  readonly facts: HandoffFacts;
  readonly projectId: string | null;
  readonly targetAccountId?: string | undefined;
}

/**
 * Single Brief assembler for account-switch, manual handoff, and Worker compaction.
 * Always uses one summary-model channel (`deps.summarize`) with `Original task request:`
 * preservation and a single deterministic fallback; there are no context-size tiers.
 */
async function assembleHandoffBrief(
  deps: Pick<OarSessionHandoffDeps, 'store' | 'teamId' | 'summarize' | 'logger'>,
  args: AssembleHandoffBriefArgs,
): Promise<{
  readonly brief: string;
  readonly summaryKind: OarHandoffSummaryKind;
  readonly diffStat: string;
}> {
  const facts = args.facts;
  let rawSummaryText: string | null = null;
  if (deps.summarize !== undefined) {
    try {
      const summarized = await deps.summarize({
        teamId: deps.teamId,
        projectId: args.projectId,
        goal: facts.goal,
        tail:
          facts.summaryTail !== undefined && facts.summaryTail !== ''
            ? facts.summaryTail
            : facts.stepLines.join('\n') || '(no prior steps recorded)',
        diffStat: facts.diffStat,
        rateLimitLine: facts.rateLimitLine,
        ...(args.targetAccountId !== undefined ? { targetAccountId: args.targetAccountId } : {}),
      });
      rawSummaryText = summarized;
    } catch (error) {
      deps.logger?.warn(
        { component: 'oar-session-handoff', event: 'compaction_summary_failed', err: error },
        'OAR handoff compaction summary failed; using the deterministic fallback',
      );
    }
  }
  const composed = composeRoleHandoffBrief({
    goal: facts.goal,
    rawSummaryText,
    fallbackBrief: deterministicHandoffBrief(facts),
    maxChars: HANDOFF_BRIEF_MAX_CHARS,
  });
  return {
    brief: composed.brief,
    summaryKind: composed.summaryKind,
    diffStat: facts.diffStat,
  };
}

export async function buildWorkerHandoffContinuationBrief(
  deps: Pick<OarSessionHandoffDeps, 'db' | 'store' | 'teamId' | 'summarize' | 'logger'>,
  input: {
    readonly sessionId: string;
    readonly linkedTodoRow?: TodoRow | undefined;
    readonly runtime?: string | undefined;
    readonly targetAccountId?: string | undefined;
  },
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
  return assembleHandoffBrief(deps, {
    facts,
    projectId,
    ...(input.targetAccountId !== undefined ? { targetAccountId: input.targetAccountId } : {}),
  });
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
  const currentAccountEntry = (() => {
    const vendor = accountVendorOfHarnessRuntime(route.runtime);
    const currentId = metadata?.accountId;
    if (vendor === null || currentId === undefined) return undefined;
    return runner.capabilities?.accounts?.[vendor]?.accounts?.find(
      (entry) => entry.id === currentId,
    );
  })();
  const currentStillUsable =
    metadata?.accountId !== undefined &&
    (currentAccountEntry === undefined ||
      (!currentAccountEntry.paused &&
        currentAccountEntry.state === 'signed-in' &&
        !(
          typeof currentAccountEntry.limitedUntil === 'number' &&
          currentAccountEntry.limitedUntil > nowMs()
        )));
  const targetAccountId =
    input.accountId !== undefined
      ? input.accountId
      : movesRunner || route.runtimeChanged
        ? workerAccountOnRunner(deps, runner, route.runtime, route.wireModel)
        : currentStillUsable
          ? metadata?.accountId
          : (workerAccountOnRunner(deps, runner, route.runtime, route.wireModel) ??
            metadata?.accountId);
  const facts = await collectHandoffFacts(deps, {
    sessionId: input.sessionId,
    linkedTodoRow,
  });
  const { brief, summaryKind } = await assembleHandoffBrief(deps, {
    facts,
    projectId,
    ...(targetAccountId !== undefined ? { targetAccountId } : {}),
  });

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
      const composedPrompt = composeHandoffPromptWithOrigin(brief, epochRestart, 'append_brief');
      const eventPlan = buildOarWorkerEventPlan(deps, {
        sessionId: input.sessionId,
        runtime: route.runtime,
        prompt: composedPrompt.prompt,
        promptOrigin: composedPrompt.promptOrigin,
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

/**
 * Atomic epoch handoff for a Worker shadow or `idle_pre_ttl` compaction that has
 * already prepared its Brief. Only applies when the session is still `warm_idle`
 * at `baseRunEpoch`, has no pending ship or switch, and is not superseded. Queued
 * owner follow-ups are preserved via `resolveFollowupEpochRestartInTransaction`.
 */
export async function applyWorkerShadowHandoff(
  deps: OarSessionHandoffDeps,
  input: {
    readonly sessionId: string;
    readonly baseRunEpoch: number;
    readonly brief: string;
    readonly trigger: 'context_threshold' | 'idle_pre_ttl';
  },
): Promise<boolean> {
  const row = deps.db.select().from(session).where(eq(session.id, input.sessionId)).get();
  if (row === undefined || row.kind !== 'worker' || row.status !== 'warm_idle') return false;
  if (row.runEpoch !== input.baseRunEpoch || row.machineId === null) return false;
  if (isSupersededWorkerSession(deps.db, input.sessionId)) return false;
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  if (metadata?.pendingAccountSwitchEpoch !== undefined) return false;
  if (metadata?.pendingModelSwitchEpoch !== undefined) return false;
  if (metadata?.pendingShip !== undefined && metadata?.pendingShip !== null) return false;

  const runnerRow = deps.db.select().from(machine).where(eq(machine.id, row.machineId)).get();
  if (runnerRow === undefined) return false;
  const linkedTodoRow = linkedTodoOf(deps, input.sessionId);
  const projectId = sessionProjectId(deps, input.sessionId, metadata, linkedTodoRow);
  const wireModel = typeof metadata?.model === 'string' ? metadata.model : undefined;
  const currentId = metadata?.accountId;
  const vendor = accountVendorOfHarnessRuntime(row.runtime);
  const caps = parseStoredCapabilities(runnerRow.capabilities);
  const currentEntry =
    vendor !== null && currentId !== undefined
      ? caps?.accounts?.[vendor]?.accounts?.find((e) => e.id === currentId)
      : undefined;
  const currentStillUsable =
    currentId !== undefined &&
    (currentEntry === undefined ||
      (!currentEntry.paused &&
        currentEntry.state === 'signed-in' &&
        !(typeof currentEntry.limitedUntil === 'number' && currentEntry.limitedUntil > nowMs())));
  const healthyAccountId = workerAccountOnRunner(deps, runnerRow, row.runtime, wireModel);
  const targetAccountId = currentStillUsable ? currentId : (healthyAccountId ?? currentId);
  const nextEpoch = row.runEpoch + 1;

  const committed = deps.db.transaction(
    () => {
      const claimed = deps.db
        .update(session)
        .set({
          status: 'opening',
          runEpoch: nextEpoch,
          runtimeSessionId: null,
          closedAt: null,
          updatedAt: nowMs(),
        })
        .where(
          and(
            eq(session.id, input.sessionId),
            eq(session.status, 'warm_idle'),
            eq(session.runEpoch, input.baseRunEpoch),
          ),
        )
        .run();
      if (claimed.changes !== 1) return null;
      if (isSupersededWorkerSession(deps.db, input.sessionId)) return null;
      const epochRestart = resolveFollowupEpochRestartInTransaction(deps, {
        sessionId: input.sessionId,
        fromEpoch: row.runEpoch,
        nextEpoch,
      });
      const composedPrompt = composeHandoffPromptWithOrigin(
        briefOrKeep(input.brief),
        epochRestart,
        'append_brief',
      );
      const eventPlan = buildOarWorkerEventPlan(deps, {
        sessionId: input.sessionId,
        runtime: row.runtime,
        prompt: composedPrompt.prompt,
        promptOrigin: composedPrompt.promptOrigin,
        runEpoch: nextEpoch,
        clientMessageId:
          epochRestart?.clientMessageId ?? `oar-compact-${input.sessionId}-${nextEpoch}`,
        projectId,
        runner: { id: runnerRow.id, name: machineRowDisplayName(runnerRow) },
        ...(wireModel !== undefined ? { model: wireModel } : {}),
        ...(targetAccountId !== undefined ? { accountId: targetAccountId } : {}),
        ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
      });
      return { epochRestart, eventPlan };
    },
    { behavior: 'immediate' },
  );
  if (committed === null) return false;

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
    compaction: {
      lastAt: nowMs(),
      trigger: input.trigger,
      route: 'handoff',
    },
  });
  deps.machineHub.sendToMachine(runnerRow.id, committed.eventPlan.event);
  deps.hub.publish(deps.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  return true;
}

function briefOrKeep(brief: string): string {
  return brief.trim() !== '' ? brief : 'Continue the current task.';
}
