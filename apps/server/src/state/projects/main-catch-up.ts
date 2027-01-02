import {
  CHIEF_NOTICE_KIND,
  mainCatchUpClientMessageId,
  NEEDS_OWNER_LABEL,
  resolveDefaultBranch,
  taskShipSchema,
  type WorkspaceTestMergeSource,
} from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  oarSessionFollowup,
  project,
  type SessionMergeConflict,
  session,
  todo,
} from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  closeMergeCardsForSession,
  closeTaskCardsForSession,
  hasPendingParkedOarQuestion,
} from '../../runtime/coordinator/coordinator-question-store.js';
import {
  type ChiefDeps,
  coordinatorThreadRow,
  ensureChief,
} from '../../runtime/coordinator/coordinator-store.js';
import { shipLandedOnBase } from '../../runtime/coordinator/delivery-fact.js';
import { removeChiefWatchesForTodos } from '../../runtime/coordinator/watch-store.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';
import {
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
  reopenTodoForFollowup,
} from '../../runtime/oar/oar-worker-dispatch.js';
import type { TestMergeHub } from '../../runtime/oar/oar-worker-dispatch-deps.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import { requestWorkspaceTestMerge } from '../../runtime/tasks/workspace-test-merge.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import { readActiveTodoWatches } from '../schedules/todo-watch-state.js';

type PublishDeps = {
  db: Db;
  hub?: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined;
  convHub?: ConversationStreamHub | undefined;
};
export type TestMergeDeps = PublishDeps & {
  store: OarStreamStore;
  testMergeHub?: TestMergeHub | undefined;
};

export type MainConflict = {
  baseSha: string;
  files: string[];
  mainFiles: string[];
  mainCommits: string[];
};

export type MergeTarget = {
  sessionId: string;
  teamId: string;
  projectId: string;
  machineId: string;
  workspace: string;
  baseBranch: string;
  source: WorkspaceTestMergeSource;
  phase: 'waiting_merge' | 'needs_input';
  shipping: boolean;
  mergeConflict: SessionMergeConflict | null;
};

export type TestMergeResult =
  | { kind: 'clean' }
  | { kind: 'landed' }
  | { kind: 'conflict'; conflict: MainConflict }
  | { kind: 'unknown' };

export function mergeTargetOf(
  deps: TestMergeDeps,
  sessionId: string,
  options?: { allowNeedsInput?: boolean },
): MergeTarget | null {
  const allowedPhases: Array<'waiting_merge' | 'needs_input'> =
    options?.allowNeedsInput === true ? ['waiting_merge', 'needs_input'] : ['waiting_merge'];
  const row = deps.db
    .select({
      sessionId: session.id,
      teamId: session.teamId,
      machineId: session.machineId,
      ship: session.ship,
      mergeConflict: session.mergeConflict,
      phase: todo.phase,
      hasChanges: todo.hasChanges,
      projectId: project.id,
      repoKind: project.repoKind,
      localPath: project.localPath,
      baseBranch: project.baseBranch,
    })
    .from(session)
    .innerJoin(todo, eq(todo.latestBuildId, session.id))
    .innerJoin(project, eq(project.id, todo.projectId))
    .where(
      and(
        eq(session.id, sessionId),
        eq(session.kind, 'worker'),
        inArray(todo.phase, allowedPhases),
        isNull(todo.archivedAt),
      ),
    )
    .get();
  if (row === undefined || row.machineId === null) return null;
  const baseBranch = resolveDefaultBranch(row.baseBranch);
  if (row.phase === 'needs_input') {
    if (
      !row.hasChanges ||
      shipLandedOnBase(row.ship, baseBranch) ||
      hasPendingParkedOarQuestion(deps.db, sessionId)
    ) {
      return null;
    }
  }
  const workspace = deps.store.readSessionMetadata(sessionId)?.workspaceFileInstance;
  if (workspace === undefined) return null;
  const source: WorkspaceTestMergeSource | null =
    row.repoKind === 'github'
      ? { kind: 'origin' }
      : row.repoKind === 'local' && row.localPath !== null && row.localPath !== ''
        ? { kind: 'local', path: row.localPath }
        : null;
  if (source === null) return null;
  return {
    sessionId: row.sessionId,
    teamId: row.teamId,
    projectId: row.projectId,
    machineId: row.machineId,
    workspace,
    baseBranch,
    source,
    phase: row.phase === 'needs_input' ? 'needs_input' : 'waiting_merge',
    shipping: row.ship?.state === 'shipping',
    mergeConflict: row.mergeConflict,
  };
}

function writeMergeConflict(
  deps: PublishDeps,
  sessionId: string,
  next: SessionMergeConflict | null,
): void {
  deps.db.update(session).set({ mergeConflict: next }).where(eq(session.id, sessionId)).run();
  const linked = deps.db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
  if (linked === undefined) return;
  deps.db
    .update(todo)
    .set({ v: linked.v + 1 })
    .where(eq(todo.id, linked.id))
    .run();
  const record = getTodo(deps, linked.id);
  if (record !== null) deps.hub?.publishTodoDoc(record.teamId, record);
}

export function isCatchUpTurn(
  deps: { db: Db; store: OarStreamStore },
  sessionId: string,
  runEpoch: number | undefined,
): boolean {
  const conflict = mergeConflictOf(deps.db, sessionId);
  if (conflict?.state !== 'handing_back' || runEpoch === undefined) return false;
  const shipId = deps.store.readSessionMetadata(sessionId)?.pendingShip?.shipId;
  if (shipId === undefined) return false;
  const catchUp = deps.db
    .select({ state: oarSessionFollowup.state, targetEpoch: oarSessionFollowup.targetEpoch })
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, sessionId),
        eq(
          oarSessionFollowup.clientMessageId,
          mainCatchUpClientMessageId(conflict.baseSha, shipId),
        ),
      ),
    )
    .get();
  return catchUp?.state !== 'queued_offline' && catchUp?.targetEpoch === runEpoch;
}

export function mergeConflictOf(db: Db, sessionId: string): SessionMergeConflict | null {
  return (
    db
      .select({ mergeConflict: session.mergeConflict })
      .from(session)
      .where(eq(session.id, sessionId))
      .get()?.mergeConflict ?? null
  );
}

export async function testMerge(
  deps: TestMergeDeps,
  target: MergeTarget,
  options?: { expectedShipId?: string | undefined },
): Promise<TestMergeResult> {
  if (deps.testMergeHub === undefined) return { kind: 'unknown' };
  const outcome = await requestWorkspaceTestMerge(
    deps.testMergeHub,
    { teamId: target.teamId, machineId: target.machineId, workspace: target.workspace },
    { baseBranch: target.baseBranch, source: target.source },
  );
  if (
    options?.expectedShipId !== undefined &&
    deps.store.readSessionMetadata(target.sessionId)?.pendingShip?.shipId !== options.expectedShipId
  )
    return { kind: 'unknown' };
  const current = mergeConflictOf(deps.db, target.sessionId);
  if (current?.state === 'handing_back' || current?.state === 'stuck') return { kind: 'unknown' };
  if (outcome.status === 'clean' || outcome.status === 'contained') {
    if (current !== null) writeMergeConflict(deps, target.sessionId, null);
    return outcome.status === 'contained' ? { kind: 'landed' } : { kind: 'clean' };
  }
  if (outcome.status !== 'conflict') return { kind: 'unknown' };
  const conflict: MainConflict = {
    baseSha: outcome.baseSha,
    files: outcome.files,
    mainFiles: outcome.mainFiles,
    mainCommits: outcome.mainCommits,
  };
  if (
    target.phase === 'waiting_merge' &&
    (current?.state !== 'conflict' || current.baseSha !== conflict.baseSha)
  ) {
    writeMergeConflict(deps, target.sessionId, {
      state: 'conflict',
      baseSha: conflict.baseSha,
      files: conflict.files,
    });
  }
  return { kind: 'conflict', conflict };
}

const BACKGROUND_TEST_EVERY_MS = 5 * 60_000;
const BACKGROUND_TESTS_PER_SWEEP = 4;
const lastBackgroundTestAt = new WeakMap<Db, Map<string, number>>();

function backgroundTestsOf(db: Db): Map<string, number> {
  let tested = lastBackgroundTestAt.get(db);
  if (tested === undefined) {
    tested = new Map();
    lastBackgroundTestAt.set(db, tested);
  }
  return tested;
}

async function markIfConflicting(deps: TestMergeDeps, sessionId: string): Promise<void> {
  const target = mergeTargetOf(deps, sessionId, { allowNeedsInput: true });
  if (
    target === null ||
    target.shipping ||
    target.mergeConflict?.state === 'handing_back' ||
    target.mergeConflict?.state === 'stuck' ||
    deps.testMergeHub?.isConnected(target.machineId) !== true
  )
    return;
  backgroundTestsOf(deps.db).set(sessionId, nowMs());
  const tested = await testMerge(deps, target);
  if (tested.kind === 'landed') {
    settleLandedWaitingMergeTodo(deps, sessionId, {
      allowNeedsInput: target.phase === 'needs_input',
      baseBranch: target.baseBranch,
    });
  }
}

export function settleLandedWaitingMergeTodo(
  deps: PublishDeps,
  sessionId: string,
  options?: {
    clearHasChanges?: boolean;
    allowNeedsInput?: boolean;
    closeTaskCards?: boolean;
    baseBranch?: string;
    landedHeadSha?: string;
  },
): boolean {
  const sessionRow = deps.db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, sessionId))
    .get();
  const shipState = sessionRow?.ship?.state;
  if (shipState === 'shipping') return false;
  const allowedPhases: Array<'waiting_merge' | 'needs_input'> =
    options?.allowNeedsInput === true ? ['waiting_merge', 'needs_input'] : ['waiting_merge'];
  const linked = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), inArray(todo.phase, allowedPhases)))
    .get();
  if (linked === undefined || linked.archivedAt !== null) return false;
  if (readActiveTodoWatches(deps.db, [linked.id]).has(linked.id)) return false;
  if (!linked.hasChanges && options?.closeTaskCards !== true) return false;
  if (linked.phase === 'needs_input' && options?.closeTaskCards !== true) {
    if (
      (options?.baseBranch !== undefined &&
        shipLandedOnBase(sessionRow?.ship, options.baseBranch)) ||
      hasPendingParkedOarQuestion(deps.db, sessionId)
    ) {
      return false;
    }
  }
  const at = nowMs();
  const changes = writeTodoPhase(deps.db, {
    target: { todoId: linked.id, allowedFromPhases: allowedPhases },
    phase: 'done',
    phaseAt: at,
    lastRunAt: at,
    ...(options?.clearHasChanges === true ? { hasChanges: false } : {}),
    nextVersion: linked.v + 1,
  });
  if (changes === 0) return false;
  deps.db.update(session).set({ mergeConflict: null }).where(eq(session.id, sessionId)).run();
  if (
    options?.baseBranch !== undefined &&
    sessionRow?.ship != null &&
    !shipLandedOnBase(sessionRow.ship, options.baseBranch)
  ) {
    const nextHead = options.landedHeadSha ?? sessionRow.ship.headSha;
    deps.db
      .update(session)
      .set({
        ship: taskShipSchema.parse({
          state: 'shipped',
          target: options.baseBranch,
          ...(nextHead !== undefined ? { headSha: nextHead } : {}),
          ...(sessionRow.ship.prUrl !== undefined ? { prUrl: sessionRow.ship.prUrl } : {}),
          ...(sessionRow.ship.ownerMessageId !== undefined
            ? { ownerMessageId: sessionRow.ship.ownerMessageId }
            : {}),
          at,
        }),
        updatedAt: at,
      })
      .where(eq(session.id, sessionId))
      .run();
  }
  const cardDeps = {
    db: deps.db,
    ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
  };
  closeMergeCardsForSession(
    cardDeps,
    sessionId,
    'Changes already landed on base branch.',
    'task_ended',
  );
  if (options?.closeTaskCards === true) {
    closeTaskCardsForSession(cardDeps, sessionId, 'Changes already landed on base branch.', {
      cancelKind: 'task_ended',
    });
  }
  removeChiefWatchesForTodos(deps.db, linked.teamId, [linked.id]);
  const updated = getTodo(deps, linked.id);
  if (updated !== null) deps.hub?.publishTodoDoc(updated.teamId, updated);
  return true;
}

function waitingWorkerSessions(db: Db, projectId?: string): string[] {
  return db
    .select({ sessionId: session.id, phase: todo.phase, hasChanges: todo.hasChanges })
    .from(todo)
    .innerJoin(session, eq(session.id, todo.latestBuildId))
    .where(
      and(
        inArray(todo.phase, ['waiting_merge', 'needs_input']),
        isNull(todo.archivedAt),
        eq(session.kind, 'worker'),
        ...(projectId !== undefined ? [eq(todo.projectId, projectId)] : []),
      ),
    )
    .all()
    .filter((row) => row.phase === 'waiting_merge' || row.hasChanges)
    .map((row) => row.sessionId);
}

export function sweepWaitingTaskTests(
  deps: TestMergeDeps & { logger?: { warn?: (obj: object, msg?: string) => void } },
  now: number,
): void {
  const tested = backgroundTestsOf(deps.db);
  const due = waitingWorkerSessions(deps.db)
    .filter((sessionId) => now - (tested.get(sessionId) ?? 0) >= BACKGROUND_TEST_EVERY_MS)
    .slice(0, BACKGROUND_TESTS_PER_SWEEP);
  for (const sessionId of due) {
    tested.set(sessionId, now);
    markIfConflicting(deps, sessionId).catch((error: unknown) => {
      deps.logger?.warn?.({ err: error, sessionId }, 'background test merge failed');
    });
  }
}

export function testWaitingTasksOfProject(
  deps: TestMergeDeps & { logger?: { warn?: (obj: object, msg?: string) => void } },
  projectId: string,
): void {
  for (const sessionId of waitingWorkerSessions(deps.db, projectId)) {
    markIfConflicting(deps, sessionId).catch((error: unknown) => {
      deps.logger?.warn?.({ err: error, sessionId }, 'test merge after a landing failed');
    });
  }
}

const MAIN_FILES_PREVIEW_LIMIT = 15;
const MAIN_COMMITS_PREVIEW_LIMIT = 10;
const MAIN_COMMIT_SUBJECT_MAX_CHARS = 120;

function dirOfPath(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx > 0 ? filePath.slice(0, idx) : '';
}

function selectRelatedMainFiles(
  mainFiles: readonly string[],
  conflictFiles: readonly string[],
): { preview: string[]; total: number; omitted: number } {
  const unique = [...new Set(mainFiles)];
  const conflictSet = new Set(conflictFiles);
  const conflictDirs = new Set(conflictFiles.map(dirOfPath));
  const related = unique.filter(
    (file) => !conflictSet.has(file) && conflictDirs.has(dirOfPath(file)),
  );
  const preview = related.slice(0, MAIN_FILES_PREVIEW_LIMIT);
  return { preview, total: unique.length, omitted: Math.max(0, unique.length - preview.length) };
}

function clipCommitSubject(subject: string): string {
  const oneLine = subject.replace(/\s+/g, ' ').trim();
  return oneLine.length <= MAIN_COMMIT_SUBJECT_MAX_CHARS
    ? oneLine
    : `${oneLine.slice(0, MAIN_COMMIT_SUBJECT_MAX_CHARS - 1)}…`;
}

export function mainCatchUpPrompt(
  input: MainConflict & { baseBranch: string; source: WorkspaceTestMergeSource },
): string {
  const fetch =
    input.source.kind === 'origin'
      ? `git fetch origin ${input.baseBranch}`
      : `git fetch ${JSON.stringify(input.source.path)} ${input.baseBranch}`;
  const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join('\n');
  const commitPreview = input.mainCommits
    .slice(0, MAIN_COMMITS_PREVIEW_LIMIT)
    .map(clipCommitSubject);
  const omittedCommits = Math.max(0, input.mainCommits.length - commitPreview.length);
  const commitsText =
    omittedCommits > 0
      ? `${list(commitPreview)}\n- ... and ${omittedCommits} more commit(s) (run \`git log --oneline HEAD..FETCH_HEAD\` if needed)`
      : list(commitPreview);
  const mainPreview = selectRelatedMainFiles(input.mainFiles, input.files);
  const mainFilesText =
    mainPreview.preview.length === 0
      ? `- ${mainPreview.total} file(s) changed outside the conflicting files (run \`git diff --stat HEAD...FETCH_HEAD\` if needed)`
      : mainPreview.omitted > 0
        ? `${list(mainPreview.preview)}\n- ... and ${mainPreview.omitted} more file(s) (run \`git diff --stat HEAD...FETCH_HEAD\` if needed)`
        : list(mainPreview.preview);
  return [
    `The owner asked to merge this task, but \`${input.baseBranch}\` moved after you finished and your branch no longer merges cleanly with it. Catch your work up first; the merge runs after you finish.`,
    '',
    `\`${input.baseBranch}\` is now at ${input.baseSha}. Its new commits:`,
    commitsText,
    '',
    `Files \`${input.baseBranch}\` changed:`,
    mainFilesText,
    '',
    'Files that conflict with your branch:',
    list(input.files),
    '',
    `1. Run \`${fetch}\`, then \`git merge FETCH_HEAD\`. Never rebase, reset or force-push.`,
    `2. Resolve each conflict so your task's intended effect still holds on top of what \`${input.baseBranch}\` changed. When \`${input.baseBranch}\` reworked the same page, component or code your change touches (a redesign, rename or move), rebuild your change on its new version instead of restoring the old code.`,
    '3. Rerun the checks your change touched. If your change is visible in the UI, take a fresh screenshot that shows it working on the new version and attach it.',
    '4. Commit the merge, then push your task branch.',
    `If your effect cannot survive on the new version without the owner deciding something, reply with one line \`${NEEDS_OWNER_LABEL}: <what they must decide>\` instead.`,
  ].join('\n');
}

export async function handBackForMainCatchUp(
  deps: OarWorkerDispatchDeps,
  target: MergeTarget,
  conflict: MainConflict,
): Promise<void> {
  const before = mergeConflictOf(deps.db, target.sessionId);
  writeMergeConflict(deps, target.sessionId, {
    state: 'handing_back',
    baseSha: conflict.baseSha,
    files: conflict.files,
  });
  try {
    await relayOarWorkerInput(
      deps,
      target.sessionId,
      {
        text: mainCatchUpPrompt({
          ...conflict,
          baseBranch: target.baseBranch,
          source: target.source,
        }),
        clientMessageId: mainCatchUpClientMessageId(
          conflict.baseSha,
          deps.store.readSessionMetadata(target.sessionId)?.pendingShip?.shipId ?? newRecordId(),
        ),
      },
      { origin: 'system' },
    );
  } catch (error) {
    writeMergeConflict(deps, target.sessionId, before);
    throw error;
  }
  reopenTodoForFollowup(deps, target.sessionId);
}

function announceStuck(
  deps: ChiefDeps,
  input: { sessionId: string; baseSha: string; reason: string },
): void {
  const todoRow = deps.db.select().from(todo).where(eq(todo.latestBuildId, input.sessionId)).get();
  if (todoRow === undefined) return;
  const thread = coordinatorThreadRow(deps, ensureChief(deps, todoRow.teamId));
  const notice = {
    id: `merge-conflict-stuck-${input.sessionId}-${input.baseSha}-${thread.id}`,
    threadId: thread.id,
    role: 'system' as const,
    content: JSON.stringify({
      kind: CHIEF_NOTICE_KIND,
      message: '',
      provenance: `merge-conflict:${todoRow.id}`,
      copy: {
        key: 'merge_conflict_stuck_notice',
        vars: { task: todoRow.title, reason: input.reason },
      },
    }),
    projectId: todoRow.projectId,
    createdAt: nowMs(),
  };
  const inserted = deps.db.insert(chiefMessage).values(notice).onConflictDoNothing().run();
  if (inserted.changes === 0) return;
  deps.convHub?.publishMessage(thread.id, notice);
}

export function markMainCatchUpStuck(deps: ChiefDeps, sessionId: string, reason: string): void {
  const current = mergeConflictOf(deps.db, sessionId);
  if (current === null) return;
  const said = reason.trim().slice(0, 2000);
  const shown = said === '' ? current.files.join(', ').slice(0, 2000) : said;
  writeMergeConflict(deps, sessionId, {
    state: 'stuck',
    baseSha: current.baseSha,
    files: current.files,
    reason: shown,
  });
  announceStuck(deps, { sessionId, baseSha: current.baseSha, reason: shown });
}

export function clearMainCatchUp(deps: PublishDeps, sessionId: string): void {
  if (mergeConflictOf(deps.db, sessionId) !== null) writeMergeConflict(deps, sessionId, null);
}

export function markMainCaughtUp(deps: PublishDeps, sessionId: string): void {
  const current = mergeConflictOf(deps.db, sessionId);
  if (current?.state !== 'handing_back') return;
  writeMergeConflict(deps, sessionId, {
    state: 'caught_up',
    baseSha: current.baseSha,
    files: current.files,
  });
}
