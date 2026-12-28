import type {
  MachineDoneBody,
  ModelUsage,
  RuntimeBlock,
  StepFailureCode,
  StepFailureDetail,
} from '@cairn/shared';
import {
  CHIEF_TURN_ERROR_KIND,
  nextIndexFinder,
  orchestratedTodoIdOf,
  stripTurnContext,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  turnErrorId,
} from '@cairn/shared';
import type { OtelObservation } from '@cairn/shared/genai-conventions';
import { otlpTraceIdOfStep } from '@cairn/shared/otel';
import { and, asc, desc, eq, inArray, isNull, ne, notLike, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { runAfterCommit } from '../../db/commit-effects.js';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorInput,
  provider,
  type StepFallbackRow,
  type StepRanModel,
  schedule,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { emitLangfuseScore, emitRuntimeStepSpan } from '../../runtime-otel.js';
import { imTurnFinished } from '../im/runtime.js';
import {
  isChiefConversation,
  type MachineDeps,
  publishStepStatus,
  type StepRow,
  stepTeamId,
  upsertChiefRow,
} from '../machines/machine-deps.js';
import { settleMemoryEditTurn } from '../memory/memory-edit-turns.js';
import { turnProvenance, WAKE_PROMPT_PREFIX } from '../oar/turn-provenance.js';
import { stepScopeProjectId } from '../projects/picked-project.js';
import { loadTeamModelCatalog, resolveTeamModelEntry } from '../providers/model-catalog.js';
import { modelKey, ranModel } from '../providers/model-fallback.js';
import { convertProviderSchedules } from '../providers/provider-schedule-conversion.js';
import { coordinatorProfile } from '../providers/routing-rules.js';
import { upsertTokenUsageWithCost } from '../providers/token-usage-cost.js';
import { finishScheduledStep } from '../schedules/schedules.js';
import { harnessRuntimeForProvider } from '../tasks/dispatch-eligibility.js';
import { deliverThreadReplyDiagrams } from '../tasks/reply-diagrams.js';
import { deliverThreadExternalOutputs } from '../tasks/reply-external-outputs.js';
import { getTodo } from '../tasks/todos.js';
import { formatCoalescedUserMessages } from './coordinator-inputs.js';
import { CHIEF_TURN_END_REASON, cancelPendingQuestions } from './coordinator-question-store.js';
import {
  clearRelayResponsiveness,
  trackRelayResponsivenessClaim,
} from './coordinator-relay-responsiveness.js';
import { coordinatorRoute } from './coordinator-route.js';
import { stepScopeProject } from './coordinator-rows.js';
import { openTurnCapture, sealCoordinatorTurnSnapshot } from './coordinator-turn-capture.js';
import { recordChiefStop, steeredMessageScopes } from './coordinator-turns.js';
import { ownerTextOf } from './owner-messages.js';
import { requeueMissedWorkerWakes } from './retry.js';
import { finishChiefTurn, notifyChiefTurn, promoteSilentResultReply } from './service.js';

export function serverTurnModel(db: Db, teamId: string, stepRow: StepRow): StepRanModel | null {
  if (stepRow.kind !== 'chief') return null;
  const route = coordinatorRoute(db, teamId, stepScopeProject(db, stepRow), stepRow.buildId);
  const model = route;
  if (model === null || model.provider === null || model.modelId === null) return null;
  return {
    provider: model.provider,
    modelId: model.modelId,
    thinkingLevel: route?.thinkingLevel ?? null,
  };
}

export function claimPendingChiefStep(
  db: MachineDeps['db'],
  stepRow: StepRow,
  options: {
    machineId: string | null;
    model?: StepRanModel | null;
    fallback?: StepFallbackRow | null;
    mcpGrant?: string[] | null;
    routedFromMachineId?: string | null;
    routedReason?: 'offline' | 'busy' | null;
    stillAuthorized?: () => boolean;
  },
): StepRow | null {
  if (options.machineId !== null) return null;
  const claimed = db.transaction((tx) => {
    const claimedAt = Math.max(nowMs(), (stepRow.claimedAt ?? 0) + 1);
    if (options.stillAuthorized !== undefined && !options.stillAuthorized()) return null;
    const input = tx
      .select()
      .from(coordinatorInput)
      .where(
        and(
          eq(coordinatorInput.stepId, stepRow.id),
          eq(coordinatorInput.kind, 'initial'),
          eq(coordinatorInput.state, 'pending'),
        ),
      )
      .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
      .get();
    if (input === undefined) return null;
    const isQueuedOwner = (owners: readonly string[]) =>
      owners.length > 0 &&
      tx
        .select({ id: chiefMessage.id })
        .from(chiefMessage)
        .where(and(inArray(chiefMessage.id, [...owners]), eq(chiefMessage.delivery, 'queue')))
        .limit(1)
        .get() !== undefined;
    const isFoldableUserInput = (row: { ownerMessageIds: readonly string[]; content: string }) =>
      row.ownerMessageIds.length > 0 &&
      !row.content.startsWith(WAKE_PROMPT_PREFIX) &&
      !isQueuedOwner(row.ownerMessageIds);
    let mergedPrompt = stepRow.prompt;
    let mergedOwners = stepRow.ownerMessageIds;
    if (isFoldableUserInput(input)) {
      const following = tx
        .select()
        .from(coordinatorInput)
        .where(
          and(
            eq(coordinatorInput.threadId, stepRow.buildId),
            eq(coordinatorInput.kind, 'initial'),
            eq(coordinatorInput.state, 'pending'),
            ne(coordinatorInput.id, input.id),
          ),
        )
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .all();
      const extras: typeof following = [];
      for (const candidate of following) {
        if (candidate.stepId === stepRow.id) continue;
        if (candidate.createdAt < input.createdAt) continue;
        if (!isFoldableUserInput(candidate)) break;
        extras.push(candidate);
      }
      if (extras.length > 0) {
        mergedOwners = [
          ...new Set([...input.ownerMessageIds, ...extras.flatMap((row) => row.ownerMessageIds)]),
        ];
        mergedPrompt = formatCoalescedUserMessages([
          input.content,
          ...extras.map((row) => row.content),
        ]);
        tx.update(coordinatorInput)
          .set({
            conversationId: stepRow.buildId,
            ownerMessageIds: mergedOwners,
            content: mergedPrompt,
          })
          .where(eq(coordinatorInput.id, input.id))
          .run();
        for (const extra of extras) {
          tx.update(coordinatorInput)
            .set({
              kind: 'steer',
              stepId: stepRow.id,
              state: 'consumed',
              conversationId: stepRow.buildId,
              entryId: extra.id,
            })
            .where(eq(coordinatorInput.id, extra.id))
            .run();
        }
      } else {
        tx.update(coordinatorInput)
          .set({ conversationId: stepRow.buildId })
          .where(eq(coordinatorInput.id, input.id))
          .run();
      }
    } else {
      tx.update(coordinatorInput)
        .set({ conversationId: stepRow.buildId })
        .where(eq(coordinatorInput.id, input.id))
        .run();
    }
    tx.delete(chiefMessage)
      .where(eq(chiefMessage.id, `chief-stop-${stepRow.id}`))
      .run();
    tx.update(chiefThread)
      .set({
        activeRun: { phase: 'chief', stepId: stepRow.id, claimedAt },
        updatedAt: claimedAt,
      })
      .where(eq(chiefThread.id, stepRow.buildId))
      .run();
    return {
      ...stepRow,
      prompt: mergedPrompt,
      ownerMessageIds: mergedOwners,
      status: 'claimed' as const,
      machineId: null,
      claimedAt,
      mcpGrant: options.mcpGrant ?? null,
    };
  });
  if (claimed !== null) {
    openTurnCapture(stepRow.id);
    trackRelayResponsivenessClaim(db, claimed, options.machineId);
  }
  return claimed;
}

export function scheduleRowOfStep(
  db: Db,
  stepRow: StepRow,
): typeof schedule.$inferSelect | undefined {
  return db.select().from(schedule).where(eq(schedule.lastRunStepId, stepRow.id)).get();
}

const REPLY_LANGUAGE_GENERIC = "the language of the user's message";
const REPLY_LANGUAGE_MIN_SHARE = 0.15;
const LETTER = /\p{L}/gu;
const REPLY_LANGUAGE_SCRIPTS: readonly [string, RegExp][] = [
  ['Chinese', /[㐀-䶿一-鿿豈-﫿]/g],
  ['Japanese', /[぀-ヿㇰ-ㇿ]/g],
  ['Korean', /[ᄀ-ᅟ㄰-㆏가-힯]/g],
  ['Russian', /\p{Script=Cyrillic}/gu],
  ['Arabic', /[؀-ۿݐ-ݿ]/g],
  ['Hindi', /[ऀ-ॿ]/g],
  ['Thai', /[฀-๿]/g],
];

const QUOTE_OR_LINK_OPENER = /[「『“"`]|https?:\/\/(?=\S)/g;
const QUOTE_ENDS: Record<string, readonly [RegExp, string]> = {
  '「': [/」/g, '」'],
  '『': [/』/g, '』'],
  '“': [/”/g, '”'],
  '"': [/["\n]/g, '"'],
  '`': [/[`\n]/g, '`'],
};

function withoutQuotesAndLinks(words: string): string {
  const closers = new Map(
    Object.entries(QUOTE_ENDS).map(([open, [stop, close]]) => [
      open,
      { endAt: nextIndexFinder(words, new RegExp(stop.source, 'g')), close },
    ]),
  );
  const linkEndAt = nextIndexFinder(words, /\s|$/g);
  const opener = new RegExp(QUOTE_OR_LINK_OPENER.source, 'g');
  let out = '';
  let copied = 0;
  for (let match = opener.exec(words); match !== null; match = opener.exec(words)) {
    const quote = closers.get(match[0]);
    let end: number;
    if (quote === undefined) {
      end = linkEndAt(opener.lastIndex);
    } else {
      const at = quote.endAt(opener.lastIndex);
      if (words.charAt(at) !== quote.close) continue;
      end = at + 1;
    }
    out += `${words.slice(copied, match.index)} `;
    copied = end;
    opener.lastIndex = end;
  }
  return out + words.slice(copied);
}

function scriptLanguageOf(words: string): string | null {
  const own = withoutQuotesAndLinks(words);
  const letters = own.match(LETTER)?.length ?? 0;
  if (letters === 0) return null;
  const counts = new Map(
    REPLY_LANGUAGE_SCRIPTS.map(([name, script]) => [name, own.match(script)?.length ?? 0] as const),
  );
  let best: [string, number] = ['', 0];
  for (const [name, count] of counts) {
    if (count > best[1]) best = [name, count];
  }
  const kana = counts.get('Japanese') ?? 0;
  const han = counts.get('Chinese') ?? 0;
  if (kana > 0 && kana * 2 > han) best = ['Japanese', kana];
  return best[1] >= 2 || best[1] / letters >= REPLY_LANGUAGE_MIN_SHARE
    ? best[0]
    : REPLY_LANGUAGE_GENERIC;
}

const OWNER_LOOKBACK_ROWS = 10;

function recentOwnerRows(db: Db, threadId: string) {
  return db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'user'),
        or(isNull(chiefMessage.origin), eq(chiefMessage.origin, 'user')),
        notLike(chiefMessage.id, `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}%`),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(OWNER_LOOKBACK_ROWS)
    .all();
}

const TASK_REQUEST_ENVELOPE_RE =
  /^【输入框选定项目：[^\n]*】|^开始任务 #\d+$|^编排请求：|^任务原文：/;

function withoutTaskRequestEnvelope(text: string): string {
  const kept = text
    .split('\n')
    .filter((line) => !line.startsWith('>') && !TASK_REQUEST_ENVELOPE_RE.test(line.trim()));
  return stripTurnContext(kept.join('\n'));
}

export function latestOwnerWordsOf(db: Db, threadId: string): string | null {
  for (const row of recentOwnerRows(db, threadId)) {
    const words = withoutTaskRequestEnvelope(ownerTextOf(row.content)).trim();
    if (words !== '') return words;
  }
  return null;
}

const SHORT_LATIN_FOLLOWUP_MAX = 24;

function ownerScriptOf(db: Db, threadId: string): string | null {
  const latest = latestOwnerWordsOf(db, threadId);
  if (latest === null) return null;
  const firstScript = scriptLanguageOf(latest);
  if (firstScript !== REPLY_LANGUAGE_GENERIC) return firstScript;
  if (withoutQuotesAndLinks(latest).replace(/\s+/g, '').length > SHORT_LATIN_FOLLOWUP_MAX) {
    return firstScript;
  }
  let skippedFirst = false;
  for (const row of recentOwnerRows(db, threadId)) {
    const words = withoutTaskRequestEnvelope(ownerTextOf(row.content)).trim();
    if (words === '') continue;
    if (!skippedFirst) {
      skippedFirst = true;
      continue;
    }
    const script = scriptLanguageOf(words);
    if (script !== null && script !== REPLY_LANGUAGE_GENERIC) return script;
  }
  return firstScript;
}

function hasLettersOf(language: string, text: string): boolean {
  return REPLY_LANGUAGE_SCRIPTS.some(
    ([name, script]) =>
      (name === language || (language === 'Japanese' && name === 'Chinese')) &&
      (text.match(script)?.length ?? 0) > 0,
  );
}

function inScript(owner: string | null, text: string): boolean {
  const own = withoutQuotesAndLinks(text);
  if (owner === null || (own.match(LETTER)?.length ?? 0) === 0) return true;
  return owner === REPLY_LANGUAGE_GENERIC
    ? !REPLY_LANGUAGE_SCRIPTS.some(([name]) => hasLettersOf(name, own))
    : hasLettersOf(owner, own);
}

export function repliesInOwnerLanguage(
  db: Db,
  threadId: string,
  replies: readonly string[],
): string[] {
  const owner = ownerScriptOf(db, threadId);
  return replies.filter((reply) => inScript(owner, reply));
}

export function inOwnerLanguage(db: Db, threadId: string, text: string): boolean {
  return inScript(ownerScriptOf(db, threadId), text);
}

export function latestChiefMemoryUsage(_db: Db, _teamId: string) {
  // Per-turn memory traces lived in the dropped step side tables.
  return null;
}

export function finishCoordinatorTurn(
  deps: MachineDeps,
  stepRow: StepRow,
  outcome: MachineDoneBody,
  observation?: OtelObservation,
  {
    endedToReadMessage = false,
    assistantText,
    runtimeBlock,
  }: {
    endedToReadMessage?: boolean;
    assistantText?: string;
    runtimeBlock?: RuntimeBlock;
  } = {},
): void {
  const { db } = deps;
  // `schedule.lastRunStepId` is the live link written when the scheduler enqueued this turn.
  const scheduleId = scheduleRowOfStep(db, stepRow)?.id ?? null;
  try {
    const teamId = stepTeamId(deps, stepRow);
    if (teamId !== null)
      runAfterCommit(deps, 'sealCoordinatorTurnSnapshot', () =>
        sealCoordinatorTurnSnapshot(db, stepRow, teamId, outcome.status, nowMs()),
      );
    runAfterCommit(deps, 'deliverReplyDiagrams', () =>
      deliverThreadReplyDiagrams(deps, {
        threadId: stepRow.buildId,
        since: stepRow.createdAt,
        createdBy: `step:${stepRow.id}`,
      }),
    );
    runAfterCommit(deps, 'deliverExternalOutputs', () =>
      deliverThreadExternalOutputs(deps, {
        threadId: stepRow.buildId,
        since: stepRow.createdAt,
        createdBy: `step:${stepRow.id}`,
      }),
    );
  } catch (err) {
    console.warn('[coordinator-steps] failed to schedule post-commit coordinator turn hooks', {
      stepId: stepRow.id,
      threadId: stepRow.buildId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  const provenance = turnProvenance(stepRow.prompt);
  const reportedSessionId =
    provenance?.startsWith('mail:') === true || provenance?.startsWith('im:') === true
      ? undefined
      : outcome.sessionId;
  const failureMessage = outcome.errorMessage?.trim()
    ? outcome.errorMessage
    : 'Coordinator turn failed without a reported reason';
  // Turn status lived on the dropped step row; the live input/session seam owns
  // turn completion now, so nothing is persisted here.
  void failureMessage;
  clearRelayResponsiveness(db, stepRow.id);
  if (outcome.status === 'stopped' && !endedToReadMessage) recordChiefStop(deps, stepRow);
  publishStepStatus(deps, stepRow.id);
  const terminalStepStatus =
    outcome.status === 'success'
      ? ('done' as const)
      : outcome.status === 'stopped'
        ? ('stopped' as const)
        : ('failed' as const);
  deps.convHub?.publishStep(stepRow.buildId, {
    id: stepRow.id,
    buildId: stepRow.buildId,
    kind: stepRow.kind,
    machineId: stepRow.machineId,
    createdAt: stepRow.createdAt,
    status: terminalStepStatus,
    checkpointCommit: null,
    skillInjection: null,
  });
  const turnTeamId = stepTeamId(deps, stepRow);
  const resolvedTurnModel = turnTeamId !== null ? serverTurnModel(db, turnTeamId, stepRow) : null;
  const runtime =
    resolvedTurnModel !== null ? harnessRuntimeForProvider(resolvedTurnModel.provider) : 'pi';
  if (outcome.status === 'success') convertProviderSchedules(deps, stepRow, runtime, nowMs());
  cancelPendingQuestions(deps, stepRow.buildId, CHIEF_TURN_END_REASON, {
    includeParked: outcome.status === 'stopped',
    cancelKind: 'turn_ended',
  });
  const threadRow = db
    .select({ teamId: chiefThread.teamId, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, stepRow.buildId))
    .get();
  void threadRow;
  const switchedProvider = false;
  if (outcome.status === 'success') requeueMissedWorkerWakes(db, stepRow.buildId, stepRow.id);
  finishChiefTurn(
    deps,
    stepRow.buildId,
    { ...outcome, sessionId: switchedProvider ? '' : reportedSessionId },
    runtime,
  );
  if (turnTeamId !== null) {
    deps.hub.publish(turnTeamId, () => ({ type: 'chief.updated' }));
  }
  const orchestratedTodoId = orchestratedTodoIdOf(stepRow.prompt);
  if (orchestratedTodoId !== null) {
    const orchestratedTodo = getTodo({ db }, orchestratedTodoId);
    if (orchestratedTodo?.phase === 'todo') {
      deps.hub.publishTodoDoc(orchestratedTodo.teamId, orchestratedTodo);
    }
  }
  if (scheduleId !== null) {
    finishScheduledStep(
      { db: deps.db, hub: deps.hub, user: deps.user, vapidKeys: deps.vapidKeys },
      stepRow,
      outcome.status === 'success'
        ? { status: 'completed' }
        : outcome.status === 'stopped'
          ? { status: 'stopped' }
          : { status: 'failed', error: outcome.errorMessage ?? 'Coordinator turn failed' },
      { ...(assistantText !== undefined ? { assistantText } : {}) },
    );
  }
  settleMemoryEditTurn(
    db,
    stepRow,
    outcome.status === 'success' ? 'success' : outcome.status === 'stopped' ? 'stopped' : 'failed',
    outcome.errorMessage ?? undefined,
  );
  if (outcome.status === 'success') promoteSilentResultReply(deps, stepRow);
  if (outcome.status === 'success' && scheduleId === null)
    notifyChiefTurn(
      deps,
      stepRow.buildId,
      stepRow.prompt,
      steeredMessageScopes(deps.db, stepRow).length > 0,
      stepRow.id,
    );
  if (outcome.status === 'failed') {
    upsertChiefRow(deps, {
      id: turnErrorId(stepRow.id),
      threadId: stepRow.buildId,
      projectId: stepScopeProjectId(stepRow),
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_TURN_ERROR_KIND,
        message: outcome.errorMessage?.trim()
          ? outcome.errorMessage
          : 'Coordinator turn failed without a reported reason',
        ...turnErrorFacts(deps, stepRow, {
          ...(outcome.failureCode !== undefined ? { code: outcome.failureCode } : {}),
          ...(outcome.failureDetail !== undefined ? { detail: outcome.failureDetail } : {}),
        }),
        ...(runtimeBlock !== undefined ? { block: runtimeBlock } : {}),
      }),
      createdAt: nowMs(),
    });
  }
  runAfterCommit(deps, 'imTurnFinished', () => imTurnFinished(stepRow, deps.db));
  runAfterCommit(deps, 'emitRuntimeStepSpan', () =>
    emitRuntimeStepSpan(db, stepRow.id, process.env, observation),
  );
  if (outcome.status === 'success') {
    runAfterCommit(deps, 'emitLangfuseScore', () =>
      emitLangfuseScore({
        traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: stepRow.buildId, stepId: stepRow.id }),
        name: 'turn_completed',
        value: 1,
      }),
    );
  } else if (outcome.status === 'stopped' && !endedToReadMessage) {
    runAfterCommit(deps, 'emitLangfuseScore', () =>
      emitLangfuseScore({
        traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: stepRow.buildId, stepId: stepRow.id }),
        name: 'user_interrupt',
        value: 0,
        ...(outcome.errorMessage ? { comment: outcome.errorMessage } : {}),
      }),
    );
  }
}

function turnErrorFacts(
  deps: MachineDeps,
  stepRow: StepRow,
  failure: { code?: StepFailureCode; detail?: StepFailureDetail } = {},
) {
  const code = stepRow.failureCode ?? failure.code;
  const elapsed =
    stepRow.claimedAt === null ? {} : { elapsedMs: Math.max(0, nowMs() - stepRow.claimedAt) };
  const failureFacts = {
    ...(code === undefined ? {} : { failureCode: code }),
    ...(code === 'workspace_busy' && failure.detail?.timeoutMs !== undefined
      ? { waitMs: failure.detail.timeoutMs }
      : {}),
  };
  const teamId = stepTeamId(deps, stepRow);
  if (teamId === null) return { ...elapsed, ...failureFacts };
  const projectId =
    deps.db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, stepRow.buildId))
      .get()?.projectId ?? null;
  const profile = coordinatorProfile(deps.db, teamId, projectId, stepRow.buildId);
  const ran = ranModel(profile, { ranModel: null, fallback: null });
  if (ran.provider === null) return { ...elapsed, ...failureFacts };
  const row = deps.db
    .select({ id: provider.id, label: provider.label, models: provider.models })
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, ran.provider)))
    .get();
  const modelId = ran.modelId ?? null;
  return {
    ...elapsed,
    ...failureFacts,
    ...(row === undefined ? {} : { providerId: row.id }),
    provider: row?.label ?? ran.provider,
    ...(modelId === null
      ? {}
      : {
          model:
            row?.models.find((m) => m.id === modelId)?.name ||
            resolveTeamModelEntry(
              loadTeamModelCatalog(deps.db, teamId),
              modelKey({ provider: ran.provider, modelId }),
              null,
              { formatFallback: false },
            ).modelName,
        }),
  };
}

export function recordStepUsage(
  deps: MachineDeps,
  stepRow: StepRow,
  usage: readonly ModelUsage[],
): void {
  const { db } = deps;
  const usageTeamId = stepTeamId(deps, stepRow);
  const mirrorsTurnUsage = stepRow.kind === 'chief' && isChiefConversation(stepRow.buildId);
  db.transaction((tx) => {
    for (const u of usage) {
      upsertTokenUsageWithCost(
        db,
        {
          buildId: stepRow.buildId,
          teamId: usageTeamId,
          model: u.model,
          delta: {
            input: u.input,
            output: u.output,
            cacheRead: u.cacheRead,
            cacheWrite: u.cacheWrite,
          },
          reportedCost: u.cost,
        },
        tx,
      );
      if (mirrorsTurnUsage) {
        tx.insert(chiefTurnUsage)
          .values({
            stepId: stepRow.id,
            threadId: stepRow.buildId,
            model: u.model,
            input: u.input,
            output: u.output,
            cacheRead: u.cacheRead,
            cacheWrite: u.cacheWrite,
            cacheWrite1h: u.cacheWrite1h ?? 0,
            ttftMs: u.ttftMs ?? null,
            contextTokens: u.contextTokens ?? null,
            contextWindow: u.contextWindow ?? null,
            compactAt: u.compactAt ?? null,
            createdAt: nowMs(),
            firstReportAt: nowMs(),
          })
          .onConflictDoUpdate({
            target: [chiefTurnUsage.stepId, chiefTurnUsage.model, chiefTurnUsage.accountId],
            set: {
              input: sql`${chiefTurnUsage.input} + ${u.input}`,
              output: sql`${chiefTurnUsage.output} + ${u.output}`,
              cacheRead: sql`${chiefTurnUsage.cacheRead} + ${u.cacheRead}`,
              cacheWrite: sql`${chiefTurnUsage.cacheWrite} + ${u.cacheWrite}`,
              cacheWrite1h: sql`${chiefTurnUsage.cacheWrite1h} + ${u.cacheWrite1h ?? 0}`,
              ttftMs: sql`coalesce(${chiefTurnUsage.ttftMs}, ${u.ttftMs ?? null})`,
              createdAt: nowMs(),
              ...(u.contextTokens !== undefined
                ? {
                    contextTokens: u.contextTokens,
                    contextWindow: u.contextWindow ?? null,
                    compactAt: u.compactAt ?? null,
                  }
                : {}),
            },
          })
          .run();
      }
      // Per-step usage rows lived in the dropped step side tables; live usage is
      // recorded on `token_usage` and `chief_turn_usage` above.
    }
  });
}

export function recordReusedInstructions(_db: Db, _stepId: string, _sentBy: string): void {
  // Memory traces lived in the dropped step side tables.
}
