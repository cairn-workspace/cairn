import type { GitReceipt } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, session, todo } from '../../db/schema.js';
import {
  evaluateWorkerArtifactCheck,
  listSessionDeliverables,
  requestTextOfTodo,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../oar/worker-artifact-check.js';
import { askQuestionContentOf } from './coordinator-question-store.js';
import {
  baseBranchOf,
  type DeliveryFact,
  deliveryFact,
  shipLandedOnBase,
} from './delivery-fact.js';
import { enrichFlushedWakePrompt } from './holding-updates.js';
import { recordedMergeRequest } from './owner-messages.js';

const MERGE_REQUEST_EXCERPT = 200;

type WakeStateKind = 'headline-chief' | 'headline-worker' | 'delivery' | 'closing';

export type WakeReceipt = Pick<GitReceipt, 'branch' | 'headSha' | 'ahead' | 'ship'>;

interface WakeStateData {
  readonly sessionId?: string;
  readonly receipt?: WakeReceipt;
}

const TOKEN_RE = /⟦wake:(headline-chief|headline-worker|delivery|closing):([^:⟧]+)(?::([^⟧]*))?⟧/g;

export function wakeStateToken(kind: WakeStateKind, todoId: string, data?: WakeStateData): string {
  const tail = data === undefined ? '' : `:${encodeURIComponent(JSON.stringify(data))}`;
  return `⟦wake:${kind}:${todoId}${tail}⟧`;
}

function dataOf(raw: string | undefined): WakeStateData {
  if (raw === undefined) return {};
  try {
    return JSON.parse(decodeURIComponent(raw)) as WakeStateData;
  } catch {
    return {};
  }
}

export const OWNER_SHAPED_DELIVERABLE_RULE =
  "Exact format first: when the user's own words or the task fix the format of the result (first line, last line, number of items, how each item reads), your reply is the result itself, copied from the Worker's text above, and its first character is the first character of that format. The task card already carries the link and the status. In every other case: ";

const TASK_LINK_FIRST =
  "Start with the task's [title](todo:<id>) link from above, so the user can open it.";

function headlineChief(phase: string): string {
  return phase === 'done' ? 'is done' : `is in state ${phase}, which is not done`;
}

function headlineWorker(phase: string): string {
  if (phase === 'done') return 'The Worker finished and the task is done.';
  if (phase === 'waiting_merge') {
    return 'The Worker finished with unmerged changes; the task is in waiting_merge.';
  }
  if (phase === 'needs_input') {
    return "The Worker's turn ended with a question for the user; the task is in needs_input.";
  }
  return `The Worker ended; the task is in state ${phase}, which is not done.`;
}

function pendingMergeCardId(
  db: Db,
  threadId: string | undefined,
  sessionId: string,
  headSha: string | undefined,
): string | null {
  if (threadId === undefined || sessionId === '') return null;
  const rows = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
    .all();
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content?.status !== 'pending' || content.merge?.sessionId !== sessionId) continue;
    if (headSha === undefined || content.merge.headSha === headSha) return row.id;
  }
  return null;
}

function closingInstruction(
  phase: string,
  landed: boolean,
  artifactWarn: boolean,
  sessionId: string,
  mergeRequest: string | null,
  existingMergeCardId: string | null = null,
): string {
  const warnPrefix = artifactWarn
    ? `The ${WORKER_ARTIFACT_CHECK_HEADER} above found a wrong or mismatched file (or missing verification evidence). If it is already shown in the conversation, first tell the user in plain words what was attached, how it differs from what the task asked for, and whether the right file has been sent or is being made again. Use steer_task if the right file is still missing. `
    : '';
  if (phase === 'done' && landed) {
    if (artifactWarn) {
      return `${warnPrefix}The merge succeeded. After the note about the file, confirm it in one short sentence with the branch and commit, or the PR link.`;
    }
    return 'The merge succeeded. Call reply_to_owner to confirm it in one short sentence with the branch and commit, or the PR link; the user has already read what changed. If the Worker reported a CI or go-live result, add it as reported, including a failure or a result it could not get.';
  }
  if (phase === 'waiting_merge') {
    if (mergeRequest === null && existingMergeCardId !== null) {
      return `${warnPrefix}A merge confirmation card (${existingMergeCardId}) for this task version (sessionId=${sessionId}) is already open for the user in this conversation. Do NOT call ask_user again. If you have already reported this task to the user, call no_action_needed with reason "already_reported".`;
    }
    const report = `${warnPrefix}Check the work for the user first: the ${WORKER_ARTIFACT_CHECK_HEADER} result above, whether the files are the kind the task asked for, the evidence that it works, and leftover temporary files (such as summary.json). If evidence is missing or temporary files are left, call steer_task to have this session add or clean them and call no_action_needed with reason "internal_only". Once the work holds up, call reply_to_owner with 1–2 plain sentences in text to tell the user what changed and the main check result. ${TASK_LINK_FIRST} If the Worker attached a report, point to it; a change of a few lines has none. Name the risk when the change touches data migration, sign-in, permissions or deletion. `;
    if (mergeRequest !== null) {
      return `${report}Then call ship_task (sessionId=${sessionId}): the user already asked for the merge (their words: ${JSON.stringify(mergeRequest.slice(0, MERGE_REQUEST_EXCERPT))}). The merge starts with that call, so describe it as started. If your check found a problem, or the user has since asked to wait, tell the user that instead of calling ship_task.`;
    }
    return `${report}Then call ask_user to ask whether to merge: mergeSessionId=${sessionId}, one short plain-text question, options as an empty array. Cairn writes the choices, target branch and version into the card, and starts the merge itself when the user agrees. Until then the change is waiting to be merged; describe it that way.`;
  }
  if (phase === 'done') {
    return `${warnPrefix}${OWNER_SHAPED_DELIVERABLE_RULE}Check the work for the user first: the ${WORKER_ARTIFACT_CHECK_HEADER} result above, whether the files are the kind the task asked for, the evidence that it works, and leftover temporary files (such as summary.json). If the task should have produced a file or evidence (slides, a spreadsheet, a document, a UI change, code that ran) and it is missing, wrong or left temporary files, call steer_task to have this session fix it and call no_action_needed with reason "internal_only". Once the work holds up, call reply_to_owner with 1–3 plain sentences in text to tell the user the result and the choices that matter to them. ${TASK_LINK_FIRST} Take the delivery state from the merge result above; where it is unknown, say so.`;
  }
  if (phase === 'needs_input') {
    return `${warnPrefix}The Worker is waiting for the user's decision. Pass on its question and options as they are, in 1–2 plain sentences, and ask the user to answer here or in the task. ${TASK_LINK_FIRST}`;
  }
  return `${warnPrefix}The task is unfinished, in state ${phase}. From the merge result above, tell the user where it stopped and whether they need to decide something.`;
}

function currentDelivery(
  db: Db,
  row: typeof todo.$inferSelect,
  data: WakeStateData,
): DeliveryFact & { suffix: string } {
  const sessionId = row.latestBuildId ?? data.sessionId ?? null;
  const ship =
    sessionId === null
      ? null
      : (db.select({ ship: session.ship }).from(session).where(eq(session.id, sessionId)).get()
          ?.ship ?? null);
  const fact = deliveryFact({
    db,
    projectId: row.projectId,
    sessionId,
    ship,
    receipt: data.receipt,
    hasChanges: row.hasChanges,
    unmergedAfterShip:
      row.phase === 'waiting_merge' && shipLandedOnBase(ship, baseBranchOf(db, row.projectId)),
  });
  const suffix = fact.noChange ? ` (buildId=${sessionId ?? ''})` : '';
  return { ...fact, suffix };
}

export function renderWakeState(
  db: Db,
  content: string,
  meta?: { readonly threadId: string; readonly stepId: string },
): string {
  const rendered = !content.includes('⟦wake:')
    ? content
    : content.replace(TOKEN_RE, (_whole, kind: WakeStateKind, todoId: string, raw?: string) => {
        const row = db.select().from(todo).where(eq(todo.id, todoId)).get();
        if (row === undefined) return '(this task no longer exists)';
        if (kind === 'headline-chief') return headlineChief(row.phase);
        if (kind === 'headline-worker') return headlineWorker(row.phase);
        const data = dataOf(raw);
        const delivery = currentDelivery(db, row, data);
        if (kind === 'closing') {
          const sessionId = row.latestBuildId ?? data.sessionId ?? null;
          const deliverables = listSessionDeliverables(db, {
            teamId: row.teamId,
            sessionId,
            todoId: row.id,
          });
          const artifactWarn =
            content.includes(`${WORKER_ARTIFACT_CHECK_HEADER} status=warn`) ||
            (deliverables.length > 0 &&
              evaluateWorkerArtifactCheck({
                title: row.title,
                requestText: requestTextOfTodo(row),
                spec: row.spec,
                deliverables,
                hasChanges: row.hasChanges,
              }).status === 'warn');
          const mergeRequest = recordedMergeRequest(db, meta?.threadId, row.mergeRequestMessageId);
          const existingMergeCardId =
            row.phase === 'waiting_merge'
              ? pendingMergeCardId(
                  db,
                  meta?.threadId,
                  sessionId ?? '',
                  data.receipt?.headSha ?? undefined,
                )
              : null;
          return closingInstruction(
            row.phase,
            delivery.landed,
            artifactWarn,
            sessionId ?? '',
            mergeRequest?.text ?? null,
            existingMergeCardId,
          );
        }
        return `${delivery.text}${delivery.suffix}`;
      });
  return meta === undefined
    ? rendered
    : enrichFlushedWakePrompt(db, meta.threadId, meta.stepId, rendered);
}
