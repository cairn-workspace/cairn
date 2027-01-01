import { redactSecrets } from '@cairn/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { coordinatorInput } from '../../db/schema.js';
import { type CutOffTurnStep, formatContinuedTurnPrompt } from '../../prompts/cut-off-turn.js';
import { formatCoalescedUserMessages } from './coordinator-inputs.js';
import { pendingQuestionInThread } from './coordinator-question-store.js';
import { readTurnOutcome } from './turn-outcome.js';

const MAX_STEPS = 40;
const MAX_STEP_INPUT_CHARS = 300;

export interface CutOffToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly inputText: string;
  readonly isError: boolean;
}

export function consumedSteers(
  db: Db,
  stepId: string,
): { readonly contents: readonly string[]; readonly ownerMessageIds: readonly string[] } {
  const steers = db
    .select({
      content: coordinatorInput.content,
      ownerMessageIds: coordinatorInput.ownerMessageIds,
    })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.stepId, stepId),
        eq(coordinatorInput.kind, 'steer'),
        eq(coordinatorInput.state, 'consumed'),
      ),
    )
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .all();
  return {
    contents: steers.map((steer) => steer.content),
    ownerMessageIds: steers.flatMap((steer) => steer.ownerMessageIds),
  };
}

function stepInput(call: CutOffToolCall): string {
  const raw =
    call.arguments === undefined ? call.inputText : (JSON.stringify(call.arguments) ?? '');
  const text = String(redactSecrets(raw).value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_STEP_INPUT_CHARS ? `${text.slice(0, MAX_STEP_INPUT_CHARS)}…` : text;
}

/**
 * The prompt that lets the next account finish a turn quota cut off after it started working, or
 * null when nothing is left to run: the turn already closed, or it waits for the owner's answer.
 */
export function continuedTurnPrompt(
  db: Db,
  input: {
    readonly threadId: string;
    readonly stepId: string | undefined;
    readonly turnStartedAt: number;
    readonly request: string;
    readonly calls: readonly CutOffToolCall[];
    readonly openCallIds: ReadonlySet<string>;
  },
): string | null {
  const { stepId } = input;
  if (stepId !== undefined && readTurnOutcome(db, stepId) !== undefined) return null;
  if (pendingQuestionInThread(db, input.threadId, { sinceCreatedAt: input.turnStartedAt }) !== null)
    return null;
  // Messages folded in when the turn was claimed are steers too, and the request has their text.
  const steers =
    stepId === undefined
      ? []
      : consumedSteers(db, stepId).contents.filter((text) => !input.request.includes(text.trim()));
  const finished = (call: CutOffToolCall) => !input.openCallIds.has(call.id);
  const recent = input.calls.slice(-MAX_STEPS);
  const dropped = input.calls.slice(0, -MAX_STEPS);
  const shown = [...dropped.filter((call) => !finished(call)), ...recent];
  const steps = shown.map(
    (call): CutOffTurnStep => ({
      tool: call.name,
      input: stepInput(call),
      result: !finished(call) ? 'unknown' : call.isError ? 'failed' : 'done',
    }),
  );
  return formatContinuedTurnPrompt({
    request: formatCoalescedUserMessages([input.request, ...steers]),
    steps,
    omitted: input.calls.length - shown.length,
  });
}
