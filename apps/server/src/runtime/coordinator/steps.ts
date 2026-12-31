import type {
  ActiveRun,
  ChiefNoticeContent,
  ChiefWakeKind,
  MachineDoneBody,
  TurnOrigin,
} from '@cairn/shared';
import {
  ASK_USER_QUESTION_KIND,
  CHIEF_NOTICE_KIND,
  CREATE_PROJECT_TOOL,
  isChiefSideThreadId,
  isChiefStepReplyId,
  isSilentWakePrompt,
  REQUEST_CODE_TOOL,
  REQUEST_CONNECTOR_TOOL,
  REQUEST_SECRET_TOOL,
} from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { coordinatorProfile } from '../../accounts/providers/routing-rules.js';
import type { Db } from '../../db/client.js';
import { runAfterCommit } from '../../db/commit-effects.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  imTurnOrigin,
} from '../../db/schema.js';
import { bindTaskWakeToChat } from '../../integrations/im/task-origin.js';
import { notifyChiefMessage } from '../../integrations/notifications/notifications.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { isStrictNoop } from '../../lib/noop.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import { memoryEditIdOfPrompt } from '../../memory/memory-edit-turns.js';
import {
  isHandBackPrompt,
  turnProvenance,
  WAKE_PROMPT_PREFIX,
} from '../../runtime/oar/turn-provenance.js';
import type { ConversationStreamHub } from '../../system/events.js';
import { wakeCoordinator } from './coordinator-context.js';
import {
  type ChiefDeps,
  insertChiefMessageOnce,
  isPersonTurn,
  parseChiefTrigger,
} from './coordinator-store.js';
import { settleChiefActiveRun } from './coordinator-turns.js';
import { directThreadMessagesSinceLastTurn, extractText, getChiefThread } from './helpers.js';
import { turnForcesOutboundApproval } from './report-turn.js';
import { readTurnOutcomeKind } from './turn-outcome.js';

type ChiefStepTrigger =
  { trigger: 'user' } | { trigger: ChiefWakeKind | 'wake'; provenance: string };

export function wakeProvenance(wakeId: string): string {
  return `wake:${wakeId}`;
}

export function enqueueChiefStep(
  deps: ChiefDeps,
  threadId: string,
  opts: {
    prompt: string;
    id?: string;
    scopeProjectId?: string | null;
    ownerMessageIds: string[];
    turnOrigin?: TurnOrigin;
    deferWake?: boolean;
    createdAt?: number;
  } & ChiefStepTrigger,
): string {
  const threadRow = getChiefThread(deps, threadId);
  if (!threadRow) throw new HttpError(404, `chief thread ${threadId}`);
  if (
    opts.trigger !== 'user' &&
    !opts.provenance.startsWith('im:') &&
    opts.ownerMessageIds.length > 0
  ) {
    throw new HttpError(403, `non-user wake (${opts.provenance}) cannot carry ownerMessageIds`);
  }
  const id = opts.id ?? newRecordId();
  const wakeDirectNote =
    opts.trigger !== 'user' ? (directThreadMessagesSinceLastTurn(deps.db, threadId) ?? '') : '';
  const prompt =
    opts.trigger === 'user'
      ? opts.prompt
      : `${WAKE_PROMPT_PREFIX}${opts.trigger}] provenance=${opts.provenance}\n${wakeDirectNote}${opts.prompt}`;
  // The legacy chief step table is retired; a turn now queues as a pending coordinator input, and
  // the thread's activeRun marks the conversation as in flight.
  deps.db.transaction((tx) => {
    tx.insert(coordinatorInput)
      .values({
        id,
        threadId,
        stepId: id,
        kind: 'initial',
        ownerMessageIds: opts.ownerMessageIds,
        content: prompt,
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: opts.createdAt ?? nowMs(),
      })
      .run();
    const existing = tx
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();
    const existingPhase =
      typeof existing?.activeRun === 'object' &&
      existing.activeRun !== null &&
      'phase' in existing.activeRun
        ? (existing.activeRun as { phase?: unknown }).phase
        : null;
    const activeRun =
      existing?.activeRun != null && existingPhase !== 'holding_updates'
        ? existing.activeRun
        : ({ phase: 'chief' } satisfies ActiveRun);
    tx.update(chiefThread)
      .set({ activeRun, updatedAt: nowMs() })
      .where(eq(chiefThread.id, threadId))
      .run();
  });
  if (opts.trigger !== 'user')
    bindTaskWakeToChat(deps.db, { stepId: id, threadId, provenance: opts.provenance });
  if (opts.deferWake !== true) {
    runAfterCommit(deps, 'wakeCoordinator', () => wakeCoordinator(threadId));
  }
  return id;
}

export function finishChiefTurn(
  deps: { db: Db },
  threadId: string,
  body: MachineDoneBody,
  runtime: string,
): void {
  const threadRow = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (!threadRow) return;
  const now = nowMs();
  deps.db
    .update(chiefThread)
    .set({
      ...(body.sessionId !== undefined
        ? { sessionId: body.sessionId, sessionRuntime: runtime }
        : {}),
      lastTurnAt: now,
      updatedAt: now,
    })
    .where(eq(chiefThread.id, threadId))
    .run();
  settleChiefActiveRun(deps.db, threadId);
  deps.db.update(chief).set({ lastTurnAt: now }).where(eq(chief.id, threadRow.chiefId)).run();
}

export function notifyChiefTurn(
  deps: ChiefDeps,
  threadId: string,
  stepPrompt?: string | null,
  consumedUserMessage = false,
  stepId?: string,
): void {
  const trigger = parseChiefTrigger(stepPrompt ?? null);
  const seenWake = trigger === 'settle' || trigger === 'failed';
  if (trigger !== 'user' && !seenWake && !consumedUserMessage) return;
  const threadRow = getChiefThread(deps, threadId);
  if (!threadRow) return;
  if (
    seenWake &&
    stepId !== undefined &&
    deps.db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `notice-result-${stepId}`))
      .get() !== undefined
  )
    return;
  const candidates = deps.db
    .select()
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'assistant'),
        sql`coalesce(case when json_valid(${chiefMessage.content}) then json_extract(${chiefMessage.content}, '$.kind') end, '') not in ('modelCall', 'toolcall')`,
        seenWake && !consumedUserMessage && stepId !== undefined
          ? eq(chiefMessage.id, `chief-msg-${stepId}`)
          : undefined,
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(10)
    .all();
  let last: (typeof candidates)[number] | undefined;
  let text: string | null = null;
  for (const row of candidates) {
    if (row.id.startsWith('attach-') || row.id.startsWith('worker-attach-')) continue;
    if (jsonKindOf(row.content) !== null) continue;
    const candidate = extractText(row.content);
    if (candidate !== null && candidate.trim() !== '') {
      last = row;
      text = candidate;
      break;
    }
  }
  if (text === null || text === '') return;
  const isDirectUserTurn = trigger === 'user' || consumedUserMessage;
  if (isStrictNoop(text, { isDirectUserTurn })) return;
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  const agentRow = chiefRow ? coordinatorProfile(deps.db, chiefRow.teamId) : null;
  notifyChiefMessage(deps, {
    threadId,
    message: text,
    projectId: last?.projectId ?? null,
    final: true,
    isDirectUserTurn,
    agent: agentRow
      ? { name: agentRow.displayName, avatarUrl: null }
      : { name: deps.user.displayName, avatarUrl: deps.user.avatarUrl },
  });
}

export function promoteSilentResultReply(
  deps: ChiefDeps,
  stepRow: {
    id: string;
    buildId: string;
    prompt: string | null;
    claimedAt: number | null;
    createdAt: number;
  },
): void {
  if (parseChiefTrigger(stepRow.prompt) !== 'settle') return;
  if (readTurnOutcomeKind(deps.db, stepRow.id) !== null) return;
  const since = stepRow.claimedAt ?? stepRow.createdAt;
  const rows = deps.db
    .select()
    .from(chiefMessage)
    .where(
      and(eq(chiefMessage.threadId, stepRow.buildId), sql`${chiefMessage.createdAt} >= ${since}`),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .all();
  const spoke = rows.some((row) => {
    if (row.role !== 'system' && row.role !== 'assistant') return false;
    const kind = jsonKindOf(row.content);
    return (
      kind === CHIEF_NOTICE_KIND ||
      kind === ASK_USER_QUESTION_KIND ||
      kind === REQUEST_SECRET_TOOL ||
      kind === REQUEST_CODE_TOOL ||
      kind === REQUEST_CONNECTOR_TOOL ||
      kind === CREATE_PROJECT_TOOL
    );
  });
  if (spoke) return;
  const hasSilentWakeEcho = rows.some(
    (row) => row.role === 'user' && isSilentWakePrompt(extractText(row.content) ?? ''),
  );
  const hasVisibleOarReply = rows.some(
    (row) =>
      isChiefStepReplyId(row.id, stepRow.id) &&
      row.role === 'assistant' &&
      jsonKindOf(row.content) === null &&
      (extractText(row.content)?.trim() ?? '') !== '',
  );
  if (hasVisibleOarReply && !hasSilentWakeEcho) return;
  const text = rows
    .filter((row) => row.role === 'assistant' && jsonKindOf(row.content) === null)
    .map((row) => extractText(row.content)?.trim() ?? '')
    .find((candidate) => candidate !== '');
  if (
    text === undefined ||
    isStrictNoop(text, { isDirectUserTurn: false }) ||
    /\bprovenance\s*[:=]/i.test(text)
  )
    return;
  const stored = insertChiefMessageOnce(deps.db, {
    id: `notice-result-${stepRow.id}`,
    threadId: stepRow.buildId,
    role: 'system',
    content: JSON.stringify({
      kind: CHIEF_NOTICE_KIND,
      message: text,
      provenance: turnProvenance(stepRow.prompt) ?? 'wake',
    } satisfies ChiefNoticeContent),
    createdAt: nowMs(),
  });
  if (stored === null) return;
  deps.convHub?.publishMessage(stepRow.buildId, stored);
  const boundToChat =
    deps.db
      .select({ stepId: imTurnOrigin.stepId })
      .from(imTurnOrigin)
      .where(eq(imTurnOrigin.stepId, stepRow.id))
      .get() !== undefined;
  if (boundToChat) return;
  notifyChiefMessage(deps, {
    threadId: stepRow.buildId,
    message: text,
    agent: { name: deps.user.displayName, avatarUrl: deps.user.avatarUrl },
  });
}

export function eventReplyUnseen(
  db: Db,
  stepRow: {
    id: string;
    buildId: string;
    prompt: string | null;
    ownerMessageIds: readonly string[] | null;
  },
): boolean {
  const prompt = stepRow.prompt ?? '';
  return (
    isSilentWakePrompt(prompt) &&
    parseChiefTrigger(prompt) !== 'settle' &&
    parseChiefTrigger(prompt) !== 'failed' &&
    !isHandBackPrompt(prompt) &&
    !isPersonTurn(stepRow) &&
    !isChiefSideThreadId(stepRow.buildId) &&
    memoryEditIdOfPrompt(prompt) === null &&
    !turnForcesOutboundApproval(db, prompt) &&
    db
      .select({ stepId: imTurnOrigin.stepId })
      .from(imTurnOrigin)
      .where(eq(imTurnOrigin.stepId, stepRow.id))
      .get() === undefined
  );
}

function jsonKindOf(content: unknown): string | null {
  const parsed =
    typeof content === 'string'
      ? (() => {
          try {
            return JSON.parse(content) as unknown;
          } catch {
            return null;
          }
        })()
      : content;
  const kind = (parsed as { kind?: unknown } | null)?.kind;
  return typeof kind === 'string' ? kind : null;
}

export function sweepAbandonedChiefSteps(
  _deps: { db: Db; convHub?: ConversationStreamHub; machineHub?: MachineWakeHub },
  _now: number = nowMs(),
): void {
  // Abandoned worker turns were reclaimed by claiming/releasing legacy step leases and heartbeats.
  // Those records are retired with the dropped step table; worker liveness now belongs to the OAR
  // session lifecycle, so there is no legacy step sweep left to run here.
}
