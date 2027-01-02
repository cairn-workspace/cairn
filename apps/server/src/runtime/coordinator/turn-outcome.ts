import { NO_ACTION_REASONS, type NoActionReason } from '@cairn/oar-runtime';
import { classifyQuietNoop } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  type CoordinatorTurnOutcomeKind,
  coordinatorTurnOutcome,
  type TurnVerificationState,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

export type { NoActionReason } from '@cairn/oar-runtime';
export type { CoordinatorTurnOutcomeKind } from '../../db/schema.js';

export type CoordinatorTurnOutcomeRow = typeof coordinatorTurnOutcome.$inferSelect;

export const FAILURE_WAKE_FALLBACK_NOTICE =
  'A task failure update ended without a report or an explicit silence decision. Open the task thread to review the latest failure details.';

export interface RecordTurnOutcomeInput {
  readonly db: Db;
  readonly turnId: string;
  readonly threadId: string;
  readonly kind: 'reply' | 'no_action';
  readonly text?: string | null | undefined;
  readonly reason?: NoActionReason | null | undefined;
  readonly evidence?: readonly string[] | undefined;
  readonly dedupeKey?: string | null | undefined;
  readonly suggestedReplies?: readonly string[] | undefined;
  readonly droppedSuggestedRepliesCount?: number | undefined;
  readonly attachmentIds?: readonly string[] | undefined;
  readonly now?: number | undefined;
}

export interface TurnOutcomeDeliveryExtras {
  readonly suggestedReplies?: readonly string[] | undefined;
  readonly droppedCount: number;
  readonly attachmentIds?: readonly string[] | undefined;
}

const turnOutcomeDeliveryExtrasByDb = new WeakMap<Db, Map<string, TurnOutcomeDeliveryExtras>>();

function rememberTurnOutcomeDeliveryExtras(
  db: Db,
  turnId: string,
  suggestedReplies: readonly string[] | undefined,
  droppedCount: number,
  attachmentIds: readonly string[] | undefined,
): void {
  if (
    suggestedReplies === undefined &&
    droppedCount <= 0 &&
    (attachmentIds === undefined || attachmentIds.length === 0)
  ) {
    return;
  }
  let byTurn = turnOutcomeDeliveryExtrasByDb.get(db);
  if (!byTurn) {
    byTurn = new Map<string, TurnOutcomeDeliveryExtras>();
    turnOutcomeDeliveryExtrasByDb.set(db, byTurn);
  }
  if (byTurn.size >= 1000) {
    const oldest = byTurn.keys().next().value;
    if (oldest !== undefined) byTurn.delete(oldest);
  }
  byTurn.set(turnId, {
    ...(suggestedReplies !== undefined ? { suggestedReplies: [...suggestedReplies] } : {}),
    droppedCount,
    ...(attachmentIds !== undefined && attachmentIds.length > 0
      ? { attachmentIds: [...attachmentIds] }
      : {}),
  });
}

export function takeTurnOutcomeDeliveryExtras(
  db: Db,
  turnId: string,
): TurnOutcomeDeliveryExtras | undefined {
  const byTurn = turnOutcomeDeliveryExtrasByDb.get(db);
  if (!byTurn) return undefined;
  const entry = byTurn.get(turnId);
  if (entry !== undefined) byTurn.delete(turnId);
  return entry;
}

export interface RecordTurnOutcomeResult {
  readonly recorded: boolean;
  readonly duplicate: boolean;
  readonly kind: CoordinatorTurnOutcomeKind;
  readonly deduplicatedBy?: 'turnId' | 'dedupeKey' | undefined;
  readonly verificationState?: TurnVerificationState | undefined;
  readonly reason?: NoActionReason | undefined;
  readonly guidance?: string | undefined;
  readonly message?: string | undefined;
}

function cleanEvidence(evidence: readonly string[] | undefined): string[] {
  if (!evidence) return [];
  return evidence
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .slice(0, 50);
}

function cleanDedupeKey(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > 200) {
    throw new HttpError(400, 'dedupeKey must be at most 200 characters');
  }
  return trimmed;
}

function normalizedPayload(row: {
  readonly kind: string;
  readonly text: string | null;
  readonly reason: string | null;
  readonly evidence: readonly string[] | null;
  readonly dedupeKey?: string | null | undefined;
}): string {
  return JSON.stringify([
    row.kind,
    row.text ?? null,
    row.reason ?? null,
    row.evidence ?? [],
    row.dedupeKey ?? null,
  ]);
}

export function readTurnOutcome(db: Db, turnId: string): CoordinatorTurnOutcomeRow | undefined {
  return db
    .select()
    .from(coordinatorTurnOutcome)
    .where(eq(coordinatorTurnOutcome.turnId, turnId))
    .get();
}

export function readTurnOutcomeKind(db: Db, turnId: string): CoordinatorTurnOutcomeKind | null {
  return readTurnOutcome(db, turnId)?.kind ?? null;
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed');
}

function duplicateTurnResult(existing: CoordinatorTurnOutcomeRow): RecordTurnOutcomeResult {
  return {
    recorded: false,
    duplicate: true,
    deduplicatedBy: 'turnId',
    kind: existing.kind,
    ...(existing.verificationState !== null
      ? { verificationState: existing.verificationState }
      : {}),
    ...(existing.reason !== null ? { reason: existing.reason } : {}),
  };
}

function insertNoActionMarker(
  db: Db,
  input: { turnId: string; threadId: string; reason: NoActionReason; now?: number | undefined },
): void {
  db.insert(coordinatorTurnOutcome)
    .values({
      turnId: input.turnId,
      threadId: input.threadId,
      kind: 'no_action',
      text: null,
      reason: input.reason,
      evidence: null,
      verificationState: 'reported',
      dedupeKey: null,
      createdAt: input.now ?? Date.now(),
    })
    .onConflictDoNothing({ target: coordinatorTurnOutcome.turnId })
    .run();
}

export function recordAbsentTurnOutcome(input: {
  readonly db: Db;
  readonly turnId: string;
  readonly threadId: string;
  readonly now?: number | undefined;
}): void {
  input.db
    .insert(coordinatorTurnOutcome)
    .values({
      turnId: input.turnId,
      threadId: input.threadId,
      kind: 'none',
      text: null,
      reason: null,
      evidence: null,
      verificationState: null,
      dedupeKey: null,
      createdAt: input.now ?? Date.now(),
    })
    .onConflictDoNothing({ target: coordinatorTurnOutcome.turnId })
    .run();
}

export function recordTurnOutcome(input: RecordTurnOutcomeInput): RecordTurnOutcomeResult {
  const turnId = input.turnId.trim();
  const threadId = input.threadId.trim();
  if (turnId === '' || threadId === '') {
    throw new HttpError(400, 'Turn outcome requires a non-empty turnId and threadId');
  }
  if (input.kind !== 'reply' && input.kind !== 'no_action') {
    throw new HttpError(400, `Unsupported turn outcome kind: ${input.kind}`);
  }

  const text = input.kind === 'reply' ? (input.text ?? '').trim() : null;
  if (input.kind === 'reply' && (text === null || text === '')) {
    throw new HttpError(400, 'reply_to_owner requires non-empty text');
  }
  const reason: NoActionReason | undefined =
    input.kind === 'no_action' ? (input.reason ?? undefined) : undefined;
  if (
    input.kind === 'no_action' &&
    (reason === undefined || !(NO_ACTION_REASONS as readonly string[]).includes(reason))
  ) {
    throw new HttpError(
      400,
      `no_action_needed requires reason in [${NO_ACTION_REASONS.join(', ')}]`,
    );
  }

  const dedupeKey = input.kind === 'reply' ? cleanDedupeKey(input.dedupeKey) : undefined;
  const evidence = cleanEvidence(input.evidence);
  const nextNorm = normalizedPayload({
    kind: input.kind,
    text,
    reason: reason ?? null,
    evidence,
    dedupeKey: dedupeKey ?? null,
  });
  const existing = readTurnOutcome(input.db, turnId);
  if (existing !== undefined) {
    if (normalizedPayload(existing) === nextNorm) return duplicateTurnResult(existing);
    throw new HttpError(
      409,
      `Turn already closed with ${existing.kind === 'no_action' ? 'no_action_needed' : 'reply_to_owner'}; ` +
        'each turn may close with only one closing tool (reply_to_owner OR no_action_needed), ' +
        'and only an identical call may be retried.',
    );
  }

  if (dedupeKey !== undefined) {
    const alreadyDelivered = input.db
      .select({ turnId: coordinatorTurnOutcome.turnId })
      .from(coordinatorTurnOutcome)
      .where(
        and(
          eq(coordinatorTurnOutcome.threadId, threadId),
          eq(coordinatorTurnOutcome.dedupeKey, dedupeKey),
          eq(coordinatorTurnOutcome.kind, 'reply'),
        ),
      )
      .get();
    if (alreadyDelivered !== undefined) {
      insertNoActionMarker(input.db, {
        turnId,
        threadId,
        reason: 'already_reported',
        now: input.now,
      });
      return {
        recorded: false,
        duplicate: true,
        deduplicatedBy: 'dedupeKey',
        kind: 'reply',
        message: 'This dedupeKey was already delivered on this thread; nothing new was sent.',
      };
    }
  }

  if (input.kind === 'reply') {
    rememberTurnOutcomeDeliveryExtras(
      input.db,
      turnId,
      input.suggestedReplies,
      input.droppedSuggestedRepliesCount ?? 0,
      input.attachmentIds,
    );
  }
  const verificationState: TurnVerificationState =
    evidence.length > 0 ? 'evidence_attached' : 'reported';
  try {
    input.db
      .insert(coordinatorTurnOutcome)
      .values({
        turnId,
        threadId,
        kind: input.kind,
        text,
        reason: reason ?? null,
        evidence: evidence.length > 0 ? evidence : null,
        verificationState,
        dedupeKey: dedupeKey ?? null,
        createdAt: input.now ?? Date.now(),
      })
      .run();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const raced = readTurnOutcome(input.db, turnId);
    if (raced !== undefined) {
      if (normalizedPayload(raced) === nextNorm) return duplicateTurnResult(raced);
      throw new HttpError(
        409,
        'Turn already closed with a different outcome; closing tools are mutually exclusive within one turn.',
      );
    }
    if (dedupeKey !== undefined) {
      insertNoActionMarker(input.db, {
        turnId,
        threadId,
        reason: 'already_reported',
        now: input.now,
      });
      return {
        recorded: false,
        duplicate: true,
        deduplicatedBy: 'dedupeKey',
        kind: 'reply',
        message:
          'A concurrent call with the same dedupeKey already claimed this alert; nothing new was sent.',
      };
    }
    throw new HttpError(409, 'Concurrent turn outcome write conflict; retry with a new turn.');
  }

  return {
    recorded: true,
    duplicate: false,
    kind: input.kind,
    verificationState,
    ...(reason !== undefined ? { reason } : {}),
    message:
      input.kind === 'no_action'
        ? 'Turn closed silently (no message will be sent to the owner). Stop now with no further tool calls or prose.'
        : 'Owner reply recorded for delivery. Turn is closed; stop now and do not call another closing tool.',
    ...(verificationState === 'reported'
      ? {
          guidance:
            'Recorded without command evidence; attach command outputs in evidence when reporting verification results. Merging remains gated by the owner merge card and CI checks.',
        }
      : {}),
  };
}

export interface OwnerTurnDeliveryPlanInput {
  readonly outcomeKind: CoordinatorTurnOutcomeKind | null;
  readonly outcomeText: string | null;
  readonly outcomeReason?: NoActionReason | null | undefined;
  readonly resultStatus: string;
  readonly assistantText: string;
  readonly settledDirectUserTurn: boolean;
  readonly explicitNotifyOnly: boolean;
  readonly failureWake: boolean;
  readonly settleFallbackNotice?: string | null | undefined;
  readonly hasOwnerQuestion: boolean;
}

export interface OwnerTurnDeliveryPlan {
  readonly deliver: boolean;
  readonly text: string;
  readonly historyText: string;
  readonly recordAbsentNone: boolean;
  readonly fallbackFailClosed: boolean;
  readonly fromClosingTool: boolean;
}

export function planOwnerTurnDelivery(input: OwnerTurnDeliveryPlanInput): OwnerTurnDeliveryPlan {
  const recordAbsentNone = input.outcomeKind === null && !input.hasOwnerQuestion;
  const structuredReplyText = input.outcomeKind === 'reply' ? (input.outcomeText ?? '').trim() : '';
  const structuredSilent =
    input.outcomeKind === 'no_action' && (input.explicitNotifyOnly || !input.settledDirectUserTurn);

  const settleFallback = (input.settleFallbackNotice ?? '').trim();
  if (
    settleFallback !== '' &&
    input.resultStatus === 'completed' &&
    input.outcomeKind === 'no_action' &&
    input.outcomeReason === 'internal_only' &&
    !input.hasOwnerQuestion
  ) {
    return {
      deliver: true,
      text: settleFallback,
      historyText: settleFallback,
      recordAbsentNone: false,
      fallbackFailClosed: true,
      fromClosingTool: false,
    };
  }
  if (structuredSilent) {
    return {
      deliver: false,
      text: '',
      historyText: '',
      recordAbsentNone: false,
      fallbackFailClosed: false,
      fromClosingTool: false,
    };
  }
  if (structuredReplyText !== '') {
    return {
      deliver: true,
      text: structuredReplyText,
      historyText: structuredReplyText,
      recordAbsentNone: false,
      fallbackFailClosed: false,
      fromClosingTool: true,
    };
  }

  const legacyNoopSuppress =
    input.outcomeKind === null &&
    classifyQuietNoop({
      text: input.assistantText,
      isDirectUserTurn: input.settledDirectUserTurn,
    }).suppress;
  if (legacyNoopSuppress) {
    return {
      deliver: false,
      text: '',
      historyText: '',
      recordAbsentNone: false,
      fallbackFailClosed: false,
      fromClosingTool: false,
    };
  }

  const prose = input.assistantText.trim();
  const hasExplicitDisposition =
    input.outcomeKind === 'reply' || input.outcomeKind === 'no_action' || input.hasOwnerQuestion;
  if (
    input.failureWake &&
    input.resultStatus === 'completed' &&
    !hasExplicitDisposition &&
    prose === ''
  ) {
    return {
      deliver: true,
      text: FAILURE_WAKE_FALLBACK_NOTICE,
      historyText: FAILURE_WAKE_FALLBACK_NOTICE,
      recordAbsentNone,
      fallbackFailClosed: true,
      fromClosingTool: false,
    };
  }
  if (
    settleFallback !== '' &&
    input.resultStatus === 'completed' &&
    !hasExplicitDisposition &&
    prose === ''
  ) {
    return {
      deliver: true,
      text: settleFallback,
      historyText: settleFallback,
      recordAbsentNone,
      fallbackFailClosed: true,
      fromClosingTool: false,
    };
  }
  const deliver = input.resultStatus === 'completed' && prose !== '' && !input.explicitNotifyOnly;
  return {
    deliver,
    text: prose,
    historyText: deliver ? prose : input.explicitNotifyOnly ? '' : input.assistantText,
    recordAbsentNone,
    fallbackFailClosed: false,
    fromClosingTool: false,
  };
}
