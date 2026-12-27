import type { GitReceipt } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session, todo } from '../../db/schema.js';
import {
  evaluateWorkerArtifactCheck,
  listSessionDeliverables,
  requestTextOfTodo,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../oar/worker-artifact-check.js';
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
  'Exception, taking precedence over all other style rules here: if the user specified an exact deliverable format in their message or task spec (first line, last line, item count, per-item format), your reply in this turn must be only the deliverable itself—copy the matching content from the Worker closing excerpt verbatim so the first character of your reply is their required first line; do not add a task link, preamble (such as "Done, here is the briefing"), closing remarks, or questions (the system already sends the task card separately).';

function headlineChief(phase: string): string {
  return phase === 'done'
    ? 'completed (done)'
    : `current phase is ${phase}, not done, do not say completed`;
}

function headlineWorker(phase: string): string {
  if (phase === 'done') return 'Worker finished; task is marked done.';
  if (phase === 'waiting_merge') {
    return 'Worker finished with unmerged changes; task is currently waiting_merge.';
  }
  if (phase === 'needs_input') {
    return 'Worker finished this turn and is waiting for the user to answer; task is currently needs_input.';
  }
  return `Worker finished; task is currently ${phase}, not done, do not say completed.`;
}

function closingInstruction(
  phase: string,
  landed: boolean,
  artifactWarn: boolean,
  sessionId: string,
  mergeRequest: string | null,
): string {
  const warnPrefix = artifactWarn
    ? `The ${WORKER_ARTIFACT_CHECK_HEADER} above found a wrong or mismatched file. Do not report this as a normal finish. If the wrong file is already shown in the conversation, first tell the user in plain words and in the user's language: what was attached, how it differs from what the task asked for, and whether the right file has been sent or has to be made again. Never show the check's label or internal IDs. Use steer_task if the right file is still missing. `
    : '';
  if (phase === 'done' && landed) {
    if (artifactWarn) {
      return `${warnPrefix}This merge/ship succeeded; after explaining the artifact issue, confirm the merge result in 1 short sentence in the user's language (for example: "Merged into main (d11074f)." or include the PR link).`;
    }
    return `This merge/ship succeeded: reply to the user in the user's language with only 1 crisp, short confirmation sentence (for example: "Merged into main (d11074f)." or include the PR link; if the Worker reported CI or rollout check results, include them honestly whether passed, failed, or unchecked). Never repeat the feature change summary again.`;
  }
  if (phase === 'waiting_merge') {
    const report = `${warnPrefix}First review the work on the user's behalf (check the ${WORKER_ARTIFACT_CHECK_HEADER} result above, whether deliverable types match the task, verification evidence, and workspace state): if a deliverable type mismatches or the Worker admitted a wrong attachment already shown in chat, explain it plainly to the user in the user's language and call steer_task if needed; if only verification evidence is missing or temporary test files (like summary.json) were left behind, silently call steer_task to have the session finish verification or clean up without reporting completion to the user yet; once verified, summarize the changes and key verification results to the user in 1–2 concise sentences in the user's language (if the Worker attached a report, point the user to it; small multi-line changes do not need a report so do not ask the Worker to add one; call out risks for data migrations, auth/permissions, or data deletion; open the first sentence with the [title](todo:<id>) task link above rather than plain text so clicking opens that Worker thread), `;
    if (mergeRequest !== null) {
      return `${report}and call ship_task (sessionId=${sessionId}) to merge directly: the user already requested it (original message: ${JSON.stringify(mergeRequest.slice(0, MERGE_REQUEST_EXCERPT))}), so do not ask again with ask_user and do not claim it is already merged or deployed. Only skip ship_task and explain the situation to the user if your review found a problem or the user later asked to hold off.`;
    }
    return `${report}then call ask_user to ask whether to merge: pass mergeSessionId=${sessionId}, write a single concise plain-text question in the user's language (never embed images, HTML, or attachment: tokens), and pass an empty options array. Cairn populates the options, target branch, and version on the card; when the user clicks merge, Cairn starts merging directly without you calling ship_task, so never replace ask_user with a plain-text trailing question and never claim it is already merged or deployed.`;
  }
  if (phase === 'done') {
    return `${warnPrefix}${OWNER_SHAPED_DELIVERABLE_RULE} First review the work on the user's behalf (check the ${WORKER_ARTIFACT_CHECK_HEADER} result above, whether deliverable types match the task, verification evidence, and workspace state): if a deliverable type mismatches or the Worker admitted a wrong attachment already shown in chat, explain it plainly to the user in the user's language and call steer_task if needed; if this task should have deliverable files or verification evidence (such as slides/spreadsheets/docs, UI changes, or code runs) but the Worker delivered nothing tangible, the preview is clearly broken, or temporary test files (like summary.json) were left behind, silently call steer_task to have the session verify, fix, or clean up without reporting completion to the user or exposing internal cleanup details in chat; once verified, summarize the outcome and key trade-offs in 1–3 concise sentences in the user's language (open the first sentence with the [title](todo:<id>) task link above rather than plain text so clicking opens that Worker thread; if delivery status is uncertain, say uncertain, and never claim it is merged or deployed).`;
  }
  if (phase === 'needs_input') {
    return `${warnPrefix}This Worker is waiting for the user's answer or decision. Do not decide for the user and do not say the task is completed; in 1–2 concise sentences in the user's language (opening with the [title](todo:<id>) task link above), relay the exact options or question the Worker needs confirmed and guide the user to decide or answer in the task.`;
  }
  return `${warnPrefix}This task is not completed; its current phase is ${phase}: tell the user in the user's language where it stopped based on the delivery fact above and whether they need to decide anything, and do not say it is completed, merged, or deployed.`;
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
  const suffix = fact.noChange
    ? ` (buildId=${sessionId ?? ''}; do not claim code was modified, committed, or merged)`
    : '';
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
        if (row === undefined) return '(task record no longer exists)';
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
            deliverables.length > 0 &&
            evaluateWorkerArtifactCheck({
              title: row.title,
              requestText: requestTextOfTodo(row),
              spec: row.spec,
              deliverables,
              hasChanges: row.hasChanges,
            }).status === 'warn';
          const mergeRequest = recordedMergeRequest(db, meta?.threadId, row.mergeRequestMessageId);
          return closingInstruction(
            row.phase,
            delivery.landed,
            artifactWarn,
            sessionId ?? '',
            mergeRequest?.text ?? null,
          );
        }
        return `${delivery.text}${delivery.suffix}`;
      });
  return meta === undefined
    ? rendered
    : enrichFlushedWakePrompt(db, meta.threadId, meta.stepId, rendered);
}
