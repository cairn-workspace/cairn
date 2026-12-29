import { asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  type CoordinatorTurnOutcomeKind,
  coordinatorTurnOutcome,
  NO_ACTION_REASONS,
  type NoActionReason,
  type TurnVerificationState,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

export type { CoordinatorTurnOutcomeKind, NoActionReason } from '../../db/schema.js';
export { NO_ACTION_REASONS } from '../../db/schema.js';

export type CoordinatorTurnOutcomeRow = typeof coordinatorTurnOutcome.$inferSelect;

export interface RecordTurnOutcomeInput {
  readonly db: Db;
  readonly turnId: string;
  readonly threadId: string;
  readonly kind: CoordinatorTurnOutcomeKind;
  readonly text?: string | null | undefined;
  readonly reason?: NoActionReason | null | undefined;
  readonly evidence?: readonly string[] | undefined;
  readonly now?: number | undefined;
}

export interface RecordTurnOutcomeResult {
  readonly recorded: boolean;
  readonly duplicate: boolean;
  readonly kind: CoordinatorTurnOutcomeKind;
  readonly verificationState?: TurnVerificationState | undefined;
  readonly reason?: NoActionReason | undefined;
  readonly guidance?: string | undefined;
}

function cleanEvidence(evidence: readonly string[] | undefined): string[] {
  if (!evidence) return [];
  return evidence
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .slice(0, 50);
}

function normalizedPayload(row: {
  readonly kind: CoordinatorTurnOutcomeKind;
  readonly text: string | null;
  readonly reason: string | null;
  readonly evidence: readonly string[] | null;
}): string {
  return JSON.stringify([row.kind, row.text ?? null, row.reason ?? null, row.evidence ?? []]);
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

export function listTurnOutcomes(db: Db, threadId: string): CoordinatorTurnOutcomeRow[] {
  return db
    .select()
    .from(coordinatorTurnOutcome)
    .where(eq(coordinatorTurnOutcome.threadId, threadId))
    .orderBy(asc(coordinatorTurnOutcome.createdAt), sql`rowid asc`)
    .all();
}

export function reduceTurnOutcome(
  rows: readonly { readonly kind: CoordinatorTurnOutcomeKind; readonly text: string | null }[],
): { readonly mode: 'reply' | 'silent' | 'none'; readonly texts: readonly string[] } {
  let texts: string[] = [];
  let sawNoAction = false;
  for (const row of rows) {
    if (row.kind === 'no_action') {
      texts = [];
      sawNoAction = true;
    } else if (row.kind === 'reply') {
      const trimmed = (row.text ?? '').trim();
      if (trimmed !== '') {
        texts.push(trimmed);
        sawNoAction = false;
      }
    }
  }
  if (texts.length > 0) return { mode: 'reply', texts };
  if (sawNoAction) return { mode: 'silent', texts: [] };
  return { mode: 'none', texts: [] };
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

  const evidence = cleanEvidence(input.evidence);
  const nextNorm = normalizedPayload({
    kind: input.kind,
    text,
    reason: reason ?? null,
    evidence,
  });
  const existing = readTurnOutcome(input.db, turnId);
  if (existing !== undefined) {
    const existingNorm = normalizedPayload(existing);
    if (existingNorm === nextNorm) {
      return {
        recorded: false,
        duplicate: true,
        kind: existing.kind,
        ...(existing.verificationState !== null
          ? { verificationState: existing.verificationState }
          : {}),
        ...(existing.reason !== null ? { reason: existing.reason } : {}),
      };
    }
    throw new HttpError(
      409,
      `Turn already closed with ${existing.kind === 'no_action' ? 'no_action_needed' : 'reply_to_owner'}; ` +
        'each turn may close with only one closing tool (reply_to_owner OR no_action_needed), ' +
        'and only an identical call may be retried.',
    );
  }

  const verificationState: TurnVerificationState =
    evidence.length > 0 ? 'evidence_attached' : 'reported';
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
      createdAt: input.now ?? Date.now(),
    })
    .run();

  return {
    recorded: true,
    duplicate: false,
    kind: input.kind,
    verificationState,
    ...(reason !== undefined ? { reason } : {}),
    ...(verificationState === 'reported'
      ? {
          guidance:
            'Recorded without command evidence; attach command outputs in evidence when reporting verification results. Merging remains gated by the owner merge card and CI checks.',
        }
      : {}),
  };
}
