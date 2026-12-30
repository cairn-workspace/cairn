import { taskShipSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session, todo } from '../../db/schema.js';
import type { GithubCheckRun, GithubPullPanel } from '../../lib/github.js';
import { parseGithubPrUrl } from '../../lib/github-pr-url.js';
import { nowMs } from '../../lib/ids.js';
import { closeMergeCardsForSession } from '../../services/coordinator/coordinator-question-store.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import { type CheckTally, latestCheckRunsByName, mergeStateOf } from './thread-pr.js';
import { getTodo } from './todo-read.js';
import { writeTodoPhase } from './todo-writers.js';

const FAILING_CONCLUSIONS: readonly string[] = ['failure', 'timed_out'];
const MAX_FAILED_NAMES = 10;

export type OarPrLandingBlocker =
  | { readonly kind: 'conflict'; readonly reason: string }
  | {
      readonly kind: 'ci_failed';
      readonly failedNames: readonly string[];
      readonly reason: string;
    };

export function detectOarPrLandingBlocker(input: {
  readonly prNumber: number;
  readonly baseBranch: string;
  readonly pull: GithubPullPanel;
  readonly runs?: readonly GithubCheckRun[] | null;
  readonly checkTally?: CheckTally | null;
}): OarPrLandingBlocker | null {
  if (input.pull.merged || input.pull.state !== 'open') return null;
  if (mergeStateOf(input.pull.mergeableState) === 'dirty') {
    return {
      kind: 'conflict',
      reason: `PR #${input.prNumber} has merge conflicts with ${input.baseBranch}. Rebase or resolve conflicts before landing.`,
    };
  }
  if (input.runs == null || input.checkTally == null || input.checkTally.running > 0) return null;
  const failedNames = latestCheckRunsByName(input.runs)
    .filter(
      (run) =>
        run.status === 'completed' &&
        FAILING_CONCLUSIONS.includes((run.conclusion ?? '').toLowerCase()),
    )
    .map((run) => run.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_FAILED_NAMES);
  if (failedNames.length === 0) return null;
  return {
    kind: 'ci_failed',
    failedNames,
    reason: `PR #${input.prNumber} CI checks failed (${failedNames.join(', ')}). Fix the failing checks before landing.`,
  };
}

export function returnWaitingMergeTodoToNeedsInput(
  deps: {
    readonly db: Db;
    readonly hub?: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined;
    readonly convHub?: ConversationStreamHub | undefined;
  },
  input: {
    readonly todoId: string;
    readonly sessionId: string;
    readonly prUrl: string;
    readonly headSha: string | null;
    readonly reason: string;
    readonly at?: number;
  },
): boolean {
  const freshTodo = deps.db.select().from(todo).where(eq(todo.id, input.todoId)).get();
  const freshSession = deps.db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, input.sessionId))
    .get();
  if (
    freshTodo === undefined ||
    freshTodo.archivedAt !== null ||
    freshTodo.latestBuildId !== input.sessionId ||
    freshTodo.phase !== 'waiting_merge' ||
    freshSession?.ship == null ||
    freshSession.ship.state === 'shipping' ||
    parseGithubPrUrl(freshSession.ship.prUrl)?.url !== input.prUrl
  ) {
    return false;
  }
  const at = input.at ?? nowMs();
  const changes = writeTodoPhase(deps.db, {
    target: { todoId: freshTodo.id, allowedFromPhases: ['waiting_merge'] },
    phase: 'needs_input',
    phaseAt: at,
    nextVersion: freshTodo.v + 1,
  });
  if (changes === 0) return false;
  const nextHead = input.headSha ?? freshSession.ship.headSha;
  deps.db
    .update(session)
    .set({
      ship: taskShipSchema.parse({
        state: 'failed',
        ...(freshSession.ship.target !== undefined ? { target: freshSession.ship.target } : {}),
        ...(nextHead !== undefined ? { headSha: nextHead } : {}),
        ...(freshSession.ship.prUrl !== undefined ? { prUrl: freshSession.ship.prUrl } : {}),
        ...(freshSession.ship.ownerMessageId !== undefined
          ? { ownerMessageId: freshSession.ship.ownerMessageId }
          : {}),
        reason: input.reason,
        at,
      }),
      updatedAt: at,
    })
    .where(eq(session.id, input.sessionId))
    .run();
  closeMergeCardsForSession(
    {
      db: deps.db,
      ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
    },
    input.sessionId,
    input.reason,
    'task_ended',
  );
  if (deps.hub !== undefined) {
    const updated = getTodo({ db: deps.db }, freshTodo.id);
    if (updated !== null) deps.hub.publishTodoDoc(updated.teamId, updated);
  }
  return true;
}
