import {
  type GitReceipt,
  latestGitReceipt,
  type OarWorkerAdditionalWorkspace,
  type OarWorkerShipSpec,
  projectRepositoryLabel,
  resolveDefaultBranch,
  type StreamRecord,
  shipClientMessageId,
  stripWorkerHandBackLines,
  type TaskShip,
  type TaskShipConflictReason,
  TURN_RUNNING_OAR_SESSION_STATUSES,
  taskBranchForSession,
  taskShipSchema,
} from '@cairn/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { oarSessionFollowup, project, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { ChiefDeps } from '../coordinator/coordinator-store.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import { type OarWorkerDispatchDeps, relayOarWorkerInput } from '../oar/oar-worker-dispatch.js';
import { repositoriesOfProjectRow } from '../projects/git.js';
import {
  clearMainCatchUp,
  handBackForMainCatchUp,
  markMainCatchUpStuck,
  mergeConflictOf,
  mergeTargetOf,
  testMerge,
} from '../projects/main-catch-up.js';
import type { TeamStreamHub } from '../system/events.js';
import {
  aheadInMergeQueue,
  inLine,
  isMerging,
  type MergeQueueEntry,
  mergeQueueEntries,
  serializesMergeQueue,
  shippingCanProgress,
} from './merge-queue.js';
import { toTodoRecord } from './todo-read.js';

const PR_URL_RE = new RegExp(
  `${['ht', 'tps?://'].join('')}[^\\s<>()"'\`]+\\/(?:pull|pulls|merge_requests)\\/\\d+`,
  'i',
);

export function buildCoordinatorShipPromptSection(
  db: Db,
  teamId: string,
  projectId: string | null = null,
): string {
  const rows = db
    .select({
      id: project.id,
      name: project.name,
      repoKind: project.repoKind,
      githubRepo: project.githubRepo,
      localPath: project.localPath,
      localMachineId: project.localMachineId,
      baseBranch: project.baseBranch,
      repositories: project.repositories,
      shipInstruction: project.shipInstruction,
      archivedAt: project.archivedAt,
    })
    .from(project)
    .where(
      projectId !== null
        ? and(eq(project.teamId, teamId), eq(project.id, projectId))
        : eq(project.teamId, teamId),
    )
    .all()
    .filter(
      (row) =>
        row.archivedAt === null &&
        (Boolean(row.githubRepo?.trim()) ||
          Boolean(row.localPath?.trim()) ||
          (row.repositories?.length ?? 0) > 0),
    );

  if (rows.length === 0) return '';

  const blocks = rows.map((row) => {
    const baseBranch = resolveDefaultBranch(row.baseBranch);
    const customTag = row.shipInstruction?.trim() ? ', custom ship rule' : '';
    const repos = repositoriesOfProjectRow(row) ?? [];
    const repoList =
      repos.length > 1
        ? `, repos: ${repos.map((r, i) => `${projectRepositoryLabel(r)}${i === 0 ? ' (default)' : ''}`).join(', ')}`
        : '';
    return `- ${row.name} (id: ${row.id}, base: ${baseBranch}${repoList}${customTag})`;
  });

  return [
    '## Merging & Shipping Project Tasks (Never Auto-Merge Unless Asked)',
    '1. When the user explicitly asks to merge/ship an existing finished task now (e.g. 「合并到 main」 / 「合并 #N」 / 「把这个任务合了」 / "merge task #N"), call `ship_task({ sessionId, ownerQuote })` on that task\'s `workerSessionId`, with `ownerQuote` copying the words that ask for it (do NOT call `steer_task` to merge — `ship_task` attaches Cairn\'s atomic merge/ship spec and starts the ship turn).',
    '2. When the user explicitly asks to merge when done (e.g. 「做完直接合并」 / "merge when done"), pass those words as `mergeRequestQuote` to `dispatch_task`, or to `steer_task` when the task is already running. The task keeps the request; call `ship_task({ sessionId })` once the Worker completes.',
    '3. NEVER call `ship_task` or send/append any merge/ship instruction unless the user explicitly asked to merge.',
    '',
    ...blocks,
  ].join('\n');
}

export function buildDefaultShipPrompt(input: {
  repoKind: 'github' | 'local';
  taskBranch: string;
  baseBranch: string;
}): string {
  if (input.repoKind === 'local') {
    return [
      `Ship the changes on branch \`${input.taskBranch}\` into the local repository's base branch \`${input.baseBranch}\`:`,
      `1. Commit any uncommitted task changes in your current worktree. Each commit subject must say what the change does (for example \`fix(web): stop ghost hover cards\`), never a copied brief header such as \`[Forwarded verbatim from the owner]\`, and keeps the commit identity already configured in your environment.`,
      `2. Run \`git fetch origin\`. If \`origin/${input.baseBranch}\` has new commits (\`git rev-list --count HEAD..origin/${input.baseBranch}\` > 0), rebase onto \`origin/${input.baseBranch}\`, resolving any conflicts while keeping both sides' intent, and rerun the tests your change touched.`,
      `3. Leave your worktree clean at the final commit on \`${input.taskBranch}\` and summarize the merge readiness. Never cd into or modify the owner's checkout outside your worktree, and never force-push; Cairn's local merge landing will atomically merge your commit into \`${input.baseBranch}\` when the owner's checkout is clean (or refuse without changing anything when dirty).`,
    ].join('\n');
  }
  return [
    `Ship the changes on branch \`${input.taskBranch}\` into base branch \`${input.baseBranch}\`:`,
    `1. Commit any uncommitted task changes in your current worktree. Each commit subject must say what the change does (for example \`fix(web): stop ghost hover cards\`), never a copied brief header such as \`[Forwarded verbatim from the owner]\`, and keeps the commit identity already configured in your environment.`,
    `2. Run \`git fetch origin\`. If \`origin/${input.baseBranch}\` has commits ahead of HEAD (\`git rev-list --count HEAD..origin/${input.baseBranch}\` > 0), rebase onto \`origin/${input.baseBranch}\`, resolve any conflicts keeping both sides' intent, and rerun the tests your change touched.`,
    `3. Check whether \`${input.baseBranch}\` uses a GitHub Merge Queue, branch protection, or PR-required ruleset (or a documented repository landing workflow) before attempting any direct push. If a Merge Queue, branch protection, or PR workflow applies, do NOT push directly to \`${input.baseBranch}\`: push the task branch \`${input.taskBranch}\` without force (if a rebase diverged \`${input.taskBranch}\` from \`origin/${input.taskBranch}\`, run \`git merge -s ours origin/${input.taskBranch}\` first so \`git push --no-force origin HEAD:refs/heads/${input.taskBranch}\` fast-forwards without force), open or update a pull request targeting \`${input.baseBranch}\`, enqueue it in the Merge Queue / enable auto-merge (\`gh pr merge --auto\`) when configured, and print the PR URL.`,
    `4. Only when \`${input.baseBranch}\` is unprotected and accepts direct pushes, push HEAD directly without force: \`git push --no-force origin HEAD:refs/heads/${input.baseBranch}\`. If that push is rejected because \`${input.baseBranch}\` moved after your fetch (git reports \`non-fast-forward\` or \`fetch first\`), go back to step 2: fetch again, rebase onto the new \`origin/${input.baseBranch}\`, resolve any conflicts keeping both sides' intent, rerun the tests your change touched, and push again. Repeat until the push lands.`,
    `5. If a direct push to \`${input.baseBranch}\` is rejected by a protection (protected branch, Merge Queue, required reviews or failing required checks), never because \`${input.baseBranch}\` moved, push the task branch \`${input.taskBranch}\` without force (reconciling diverged \`origin/${input.taskBranch}\` with \`git merge -s ours origin/${input.taskBranch}\` first if needed), open a pull request targeting \`${input.baseBranch}\` (enqueuing via \`gh pr merge --auto\` if the repo enables Merge Queue / auto-merge), print its URL, and clearly report why direct push to \`${input.baseBranch}\` was rejected.`,
    `6. After a direct push lands or a PR/Merge Queue entry is queued, follow the CI runs or merge queue status with the forge's own CLI until settled, then check the change where the project deploys when the repository says how. Report each result, including what failed or could not be checked.`,
    `7. Never force-push.`,
  ].join('\n');
}

export function buildShipTurnPrompt(input: {
  shipInstruction: string | null | undefined;
  repoKind: 'github' | 'local';
  taskBranch: string;
  baseBranch: string;
  additionalWorkspaces?: readonly OarWorkerAdditionalWorkspace[] | undefined;
}): { prompt: string; customInstruction: boolean } {
  const custom = input.shipInstruction?.trim() ?? '';
  if (custom !== '') {
    return { prompt: custom, customInstruction: true };
  }
  const basePrompt = buildDefaultShipPrompt({
    repoKind: input.repoKind,
    taskBranch: input.taskBranch,
    baseBranch: input.baseBranch,
  });
  const extras = input.additionalWorkspaces ?? [];
  if (extras.length === 0) {
    return { prompt: basePrompt, customInstruction: false };
  }
  const extraLines = extras.map(
    (extra) =>
      `- ${extra.repoKey}: branch \`${extra.branch ?? input.taskBranch}\` -> base \`${resolveDefaultBranch(extra.baseBranch)}\` (${extra.repoKind})`,
  );
  return {
    prompt: [
      basePrompt,
      '',
      'Additional repositories prepared for this task (commit, rebase, and ship/open a separate PR in EACH repository that has changes, and print every PR URL next to its repository name):',
      ...extraLines,
    ].join('\n'),
    customInstruction: false,
  };
}

function throwShipConflict(reason: TaskShipConflictReason, message: string): never {
  throw new HttpError(409, message, reason);
}

function publishLinkedTodoForSession(
  db: Db,
  hub: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined,
  sessionId: string,
): void {
  if (hub === undefined) return;
  const todoRow = db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
  if (todoRow === undefined) return;
  const nextV = todoRow.v + 1;
  db.update(todo).set({ v: nextV }).where(eq(todo.id, todoRow.id)).run();
  const freshRow = db.select().from(todo).where(eq(todo.id, todoRow.id)).get();
  if (freshRow === undefined) return;
  hub.publishTodoDoc(freshRow.teamId, toTodoRecord({ db }, freshRow));
}

function latestAssistantTextForEpoch(records: readonly StreamRecord[], runEpoch: number): string {
  // Slice to records after the latest user turn in this runEpoch so warm-idle
  // resumes only inspect the Ship turn's assistant output, and join streaming
  // text_delta chunks without injecting newlines between tokens.
  let startIdx = 0;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec && rec.runEpoch === runEpoch && rec.kind === 'user') {
      startIdx = i + 1;
      break;
    }
  }
  const chunks: string[] = [];
  for (let i = startIdx; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || rec.runEpoch !== runEpoch || rec.kind !== 'assistant') continue;
    const payload = rec.payload as { type?: unknown; text?: unknown; delta?: unknown } | null;
    if (!payload) continue;
    if (typeof payload.delta === 'string') {
      chunks.push(payload.delta);
    } else if (typeof payload.text === 'string') {
      if (payload.type === 'text_delta') {
        chunks.push(payload.text);
      } else {
        if (chunks.length > 0 && !chunks[chunks.length - 1]?.endsWith('\n')) {
          chunks.push('\n');
        }
        chunks.push(payload.text);
      }
    }
  }
  return stripWorkerHandBackLines(chunks.join('').trim());
}

function latestErrorTextForEpoch(records: readonly StreamRecord[], runEpoch: number): string {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (!rec || rec.runEpoch !== runEpoch || rec.kind !== 'error') continue;
    const payload = rec.payload as { reason?: unknown; message?: unknown } | null;
    const msg =
      typeof payload?.reason === 'string'
        ? payload.reason
        : typeof payload?.message === 'string'
          ? payload.message
          : '';
    if (msg.trim() !== '') return msg.trim();
  }
  return '';
}

function latestEpochReceipt(records: readonly StreamRecord[], runEpoch: number): GitReceipt | null {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (!rec || rec.runEpoch !== runEpoch) continue;
    const found = latestGitReceipt([rec]);
    if (found !== null) return found;
  }
  return null;
}

export type ShipPlan = {
  prompt: string;
  shipSpec: OarWorkerShipSpec;
  targetBranch: string;
  projectId: string;
  repoKind: 'github' | 'local';
  headSha: string;
  fileCount: number;
};

export function shipPlanOf(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  shipId: string,
): ShipPlan {
  const row = deps.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (!row || row.teamId !== deps.teamId) {
    throw notFound(`OAR session ${sessionId}`);
  }
  if (row.kind !== 'worker') {
    throwShipConflict('not-a-project-task', 'Only project task worker sessions can be shipped.');
  }
  const metadata = deps.store.readSessionMetadata(sessionId);
  const projectId =
    deps.db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, deps.teamId)))
      .get()?.projectId ?? null;
  if (projectId === null) {
    throwShipConflict('not-a-project-task', 'Session is not bound to a project task.');
  }
  const projectRow = deps.db
    .select()
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.teamId, deps.teamId)))
    .get();
  if (projectRow === undefined || projectRow.personalOwnerId !== null) {
    throwShipConflict('not-a-project-task', 'Session is not a project task.');
  }

  const workspace = metadata?.workspace;
  const records = deps.store.readAll(sessionId);
  const receipt = latestGitReceipt(records);
  if (
    workspace === undefined ||
    (projectRow.repoKind !== 'github' && projectRow.repoKind !== 'local') ||
    receipt?.reason === 'repo_missing'
  ) {
    throwShipConflict('no-git-workspace', 'Task has no git workspace.');
  }

  const additionalReceipts = receipt?.additionalReceipts ?? [];
  const hasAdditionalChanges = additionalReceipts.some(
    (extra) => extra.headSha !== null && extra.reason !== 'no_changes' && extra.ahead > 0,
  );
  const primaryUnshipped =
    receipt !== null &&
    receipt.headSha !== null &&
    receipt.reason !== 'no_changes' &&
    (receipt.ahead > 0 || receipt.ship !== undefined) &&
    !(
      row.ship?.state === 'shipped' &&
      row.ship.headSha === receipt.headSha &&
      row.ship.prUrl === undefined
    );
  if (receipt === null || (!primaryUnshipped && !hasAdditionalChanges)) {
    throwShipConflict('nothing-to-ship', 'Task has no unshipped commits.');
  }

  const targetBranch = resolveDefaultBranch(projectRow.baseBranch, workspace.baseBranch);
  const sessionBranch = workspace.branch ?? taskBranchForSession(sessionId);
  const additionalWorkspaces = metadata?.additionalWorkspaces ?? [];
  const additionalTargets =
    additionalWorkspaces.length > 0
      ? additionalWorkspaces.map((extra) => ({
          repoKey: extra.repoKey,
          targetBranch: resolveDefaultBranch(extra.baseBranch),
        }))
      : undefined;
  const { prompt, customInstruction } = buildShipTurnPrompt({
    shipInstruction: projectRow.shipInstruction,
    repoKind: workspace.repoKind,
    taskBranch: receipt.branch || sessionBranch,
    baseBranch: targetBranch,
    ...(additionalWorkspaces.length > 0 ? { additionalWorkspaces } : {}),
  });
  return {
    prompt,
    shipSpec: {
      shipId,
      targetBranch,
      customInstruction,
      ...(additionalTargets !== undefined ? { additionalTargets } : {}),
    },
    targetBranch,
    projectId: projectRow.id,
    repoKind: workspace.repoKind,
    headSha: receipt.headSha ?? additionalReceipts.find((r) => r.headSha !== null)?.headSha ?? '',
    fileCount:
      receipt.files.length +
      (receipt.omittedFiles ?? 0) +
      additionalReceipts.reduce((acc, r) => acc + r.files.length + (r.omittedFiles ?? 0), 0),
  };
}

function sessionIsBusy(deps: OarWorkerDispatchDeps, sessionId: string, status: string): boolean {
  if (
    (TURN_RUNNING_OAR_SESSION_STATUSES as readonly string[]).includes(status) ||
    status === 'stopping'
  )
    return true;
  return (
    deps.db
      .select({ id: oarSessionFollowup.id })
      .from(oarSessionFollowup)
      .where(
        and(
          eq(oarSessionFollowup.sessionId, sessionId),
          inArray(oarSessionFollowup.state, ['relayed', 'resuming']),
        ),
      )
      .get() !== undefined
  );
}

export function startOarSessionShip(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  confirmed?: { headSha?: string; ownerMessageId?: string },
): { shipId: string; queued: boolean; ahead: number } {
  const row = deps.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (!row || row.teamId !== deps.teamId) {
    throw notFound(`OAR session ${sessionId}`);
  }
  if (isMerging(row.ship)) {
    throwShipConflict('already-shipping', 'This task is already shipping.');
  }
  if (sessionIsBusy(deps, sessionId, row.status)) {
    throwShipConflict('session-running', 'Wait for the current turn to finish before shipping.');
  }

  const shipId = `ship_${newRecordId()}`;
  const { shipSpec, targetBranch, projectId, headSha } = shipPlanOf(deps, sessionId, shipId);
  if (confirmed?.headSha !== undefined && confirmed.headSha !== headSha) {
    throwShipConflict('head-moved', 'The task has newer commits than the ones confirmed.');
  }
  const at = mergeQueueEntries(deps.db, deps.teamId, projectId).reduce(
    (latest, entry) => Math.max(latest, entry.ship.at + 1),
    nowMs(),
  );
  deps.db.transaction(() => {
    deps.db
      .update(session)
      .set({
        ship: taskShipSchema.parse({
          state: 'queued',
          target: targetBranch,
          ...(confirmed?.ownerMessageId !== undefined
            ? { ownerMessageId: confirmed.ownerMessageId }
            : {}),
          at,
        }),
        updatedAt: at,
      })
      .where(eq(session.id, sessionId))
      .run();
    const linked = deps.db
      .select({ id: todo.id, phase: todo.phase })
      .from(todo)
      .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, deps.teamId)))
      .get();
    if (linked !== undefined) {
      // One request covers one merge: work added afterwards needs a new one.
      deps.db.update(todo).set({ mergeRequestMessageId: null }).where(eq(todo.id, linked.id)).run();
    }
    if (linked?.phase === 'needs_input') {
      deps.db
        .update(todo)
        .set({ phase: 'waiting_merge', phaseAt: at, v: sql`${todo.v} + 1` })
        .where(eq(todo.id, linked.id))
        .run();
    }
  });
  deps.store.writeSessionMetadata(sessionId, {
    ...(deps.store.readSessionMetadata(sessionId) ?? {}),
    pendingShip: { ...shipSpec, startedAt: at },
  });
  publishLinkedTodoForSession(deps.db, deps.hub, sessionId);
  advanceMergeQueue(deps, projectId);
  const entries = mergeQueueEntries(deps.db, deps.teamId, projectId);
  const ahead = aheadInMergeQueue(entries, sessionId);
  return { shipId, queued: ahead !== null, ahead: ahead ?? 0 };
}

export function advanceMergeQueues(deps: OarWorkerDispatchDeps): void {
  const projectIds = new Set(
    mergeQueueEntries(deps.db, deps.teamId)
      .filter(
        (entry) =>
          entry.ship.state === 'queued' ||
          (entry.ship.state === 'shipping' && !shippingCanProgress(entry)),
      )
      .map((entry) => entry.projectId),
  );
  for (const projectId of projectIds) advanceMergeQueue(deps, projectId);
}

export function advanceMergeQueueOfSession(deps: OarWorkerDispatchDeps, sessionId: string): void {
  const projectId = deps.db
    .select({ projectId: todo.projectId })
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, deps.teamId)))
    .get()?.projectId;
  if (projectId != null) advanceMergeQueue(deps, projectId);
}

function advanceMergeQueue(deps: OarWorkerDispatchDeps, projectId: string): void {
  const entries = mergeQueueEntries(deps.db, deps.teamId, projectId);
  const connected = (entry: MergeQueueEntry) =>
    entry.machineId !== null && deps.machineHub.isConnected(entry.machineId);
  const waiting: MergeQueueEntry[] = [];
  for (const entry of entries) {
    if (entry.ship.state === 'shipping') {
      if (!shippingCanProgress(entry)) settleStoppedMerge(deps, entry.sessionId);
      continue;
    }
    if (!inLine(entry) || sessionIsBusy(deps, entry.sessionId, entry.status)) {
      endMerge(deps, entry.sessionId);
    } else waiting.push(entry);
  }
  const holding = new Set(
    entries
      .filter(
        (entry) =>
          serializesMergeQueue(entry) &&
          entry.ship.state === 'shipping' &&
          shippingCanProgress(entry) &&
          entry.status !== 'rate_limited' &&
          connected(entry),
      )
      .map((entry) => entry.target),
  );
  const started = new Set<string>();
  for (const entry of waiting) {
    const linked = deps.db
      .select({ id: todo.id, phase: todo.phase })
      .from(todo)
      .where(and(eq(todo.latestBuildId, entry.sessionId), eq(todo.teamId, deps.teamId)))
      .get();
    if (linked?.phase === 'needs_input') {
      deps.db
        .update(todo)
        .set({ phase: 'waiting_merge', phaseAt: nowMs(), v: sql`${todo.v} + 1` })
        .where(eq(todo.id, linked.id))
        .run();
      publishLinkedTodoForSession(deps.db, deps.hub, entry.sessionId);
    }
    if (!connected(entry)) continue;
    const serialize = serializesMergeQueue(entry);
    if (serialize && (holding.has(entry.target) || started.has(entry.target))) continue;
    if (startQueueTurn(deps, entry.sessionId) && serialize) started.add(entry.target);
  }
}

function startQueueTurn(deps: OarWorkerDispatchDeps, sessionId: string): boolean {
  const pending = deps.store.readSessionMetadata(sessionId)?.pendingShip;
  let targetBranch: string;
  try {
    if (pending == null) throw new Error('no pending ship');
    targetBranch = shipPlanOf(deps, sessionId, pending.shipId).targetBranch;
  } catch {
    endMerge(deps, sessionId);
    return false;
  }
  const prevOwnerMessageId = deps.db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, sessionId))
    .get()?.ship?.ownerMessageId;
  deps.db
    .update(session)
    .set({
      ship: taskShipSchema.parse({
        state: 'shipping',
        target: targetBranch,
        ...(prevOwnerMessageId !== undefined ? { ownerMessageId: prevOwnerMessageId } : {}),
        at: nowMs(),
      }),
      updatedAt: nowMs(),
    })
    .where(eq(session.id, sessionId))
    .run();
  publishLinkedTodoForSession(deps.db, deps.hub, sessionId);
  beginMerge(deps, sessionId, pending.shipId).catch((error: unknown) => {
    deps.logger?.warn({ err: error, sessionId }, 'starting the merge failed');
  });
  return true;
}

async function beginMerge(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  shipId: string,
): Promise<void> {
  if (!isActiveShip(deps, sessionId, shipId)) return;
  if (mergeConflictOf(deps.db, sessionId)?.state === 'stuck') clearMainCatchUp(deps, sessionId);
  const target = mergeTargetOf(deps, sessionId);
  const tested =
    target === null
      ? null
      : await endMergeIfNotRelayed(deps, sessionId, shipId, () =>
          testMerge(deps, target, { expectedShipId: shipId }),
        );
  if (!isActiveShip(deps, sessionId, shipId)) {
    releaseOrphanedShippingLock(deps, sessionId, shipId);
    return;
  }
  if (target !== null && tested?.kind === 'conflict') {
    await endMergeIfNotRelayed(deps, sessionId, shipId, () =>
      handBackForMainCatchUp(deps, target, tested.conflict),
    );
    return;
  }
  await relayShipTurn(deps, sessionId, shipId);
}

function isActiveShip(
  deps: { db: Db; store: OarStreamStore },
  sessionId: string,
  shipId: string,
): boolean {
  const ship = deps.db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, sessionId))
    .get()?.ship;
  return (
    ship?.state === 'shipping' &&
    deps.store.readSessionMetadata(sessionId)?.pendingShip?.shipId === shipId
  );
}

function releaseShippingLock(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  expectedShipId?: string,
): boolean {
  const released = deps.db.transaction(() => {
    const ship = deps.db
      .select({ ship: session.ship })
      .from(session)
      .where(eq(session.id, sessionId))
      .get()?.ship;
    if (ship?.state !== 'shipping') return false;
    if (expectedShipId !== undefined) {
      const currentShipId = deps.store.readSessionMetadata(sessionId)?.pendingShip?.shipId;
      if (currentShipId !== undefined && currentShipId !== expectedShipId) return false;
    }
    deps.db
      .update(session)
      .set({ ship: null, updatedAt: nowMs() })
      .where(eq(session.id, sessionId))
      .run();
    return true;
  });
  if (!released) return false;
  const metadata = deps.store.readSessionMetadata(sessionId);
  if (metadata?.pendingShip != null) {
    deps.store.writeSessionMetadata(sessionId, { ...metadata, pendingShip: null });
  }
  publishLinkedTodoForSession(deps.db, deps.hub, sessionId);
  advanceMergeQueueOfSession(deps, sessionId);
  return true;
}

function releaseOrphanedShippingLock(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  expectedShipId: string,
): void {
  if (deps.store.readSessionMetadata(sessionId)?.pendingShip == null) {
    releaseShippingLock(deps, sessionId, expectedShipId);
  }
}

export function rollbackMergeIfStillPending(
  deps: { db: Db; store: OarStreamStore; hub?: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined },
  sessionId: string,
  expected: { shipId: string | null; shipAt: number | null },
): boolean {
  const currentShip = deps.db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, sessionId))
    .get()?.ship;
  if (currentShip?.state !== 'shipping') return false;
  if (expected.shipAt !== null && currentShip.at !== expected.shipAt) return false;
  const currentPendingShipId =
    deps.store.readSessionMetadata(sessionId)?.pendingShip?.shipId ?? null;
  if (
    expected.shipId !== null
      ? currentPendingShipId !== expected.shipId
      : currentPendingShipId !== null
  ) {
    return false;
  }
  endMerge(deps, sessionId);
  return true;
}

async function endMergeIfNotRelayed<T>(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  shipId: string,
  relay: () => Promise<T>,
): Promise<T> {
  const expectedShipAt =
    deps.db.select({ ship: session.ship }).from(session).where(eq(session.id, sessionId)).get()
      ?.ship?.at ?? null;
  try {
    return await relay();
  } catch (error) {
    if (
      rollbackMergeIfStillPending(deps, sessionId, {
        shipId,
        shipAt: expectedShipAt,
      })
    ) {
      clearMainCatchUp(deps, sessionId);
      advanceMergeQueueOfSession(deps, sessionId);
    }
    throw error;
  }
}

export function endMerge(
  deps: { db: Db; store: OarStreamStore; hub?: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined },
  sessionId: string,
  ship: TaskShip | null = null,
): void {
  deps.db.update(session).set({ ship, updatedAt: nowMs() }).where(eq(session.id, sessionId)).run();
  const metadata = deps.store.readSessionMetadata(sessionId);
  if (metadata?.pendingShip != null) {
    deps.store.writeSessionMetadata(sessionId, { ...metadata, pendingShip: null });
  }
  publishLinkedTodoForSession(deps.db, deps.hub, sessionId);
}

async function relayShipTurn(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  shipId: string,
): Promise<void> {
  if (!isActiveShip(deps, sessionId, shipId)) {
    releaseOrphanedShippingLock(deps, sessionId, shipId);
    return;
  }
  await endMergeIfNotRelayed(deps, sessionId, shipId, async () => {
    const { prompt } = shipPlanOf(deps, sessionId, shipId);
    await relayOarWorkerInput(
      deps,
      sessionId,
      { text: prompt, clientMessageId: shipClientMessageId(shipId) },
      { origin: 'coordinator' },
    );
  });
}

export async function continueMergeAfterCatchUp(
  deps: ChiefDeps & { store: OarStreamStore; dispatchDeps: OarWorkerDispatchDeps },
  sessionId: string,
): Promise<void> {
  const caughtUp = mergeConflictOf(deps.db, sessionId);
  if (caughtUp?.state !== 'caught_up') return;
  const shipId = deps.store.readSessionMetadata(sessionId)?.pendingShip?.shipId;
  const target = mergeTargetOf(deps.dispatchDeps, sessionId);
  if (
    shipId === undefined ||
    target === null ||
    !target.shipping ||
    !isActiveShip(deps, sessionId, shipId)
  ) {
    clearMainCatchUp(deps, sessionId);
    releaseShippingLock(deps.dispatchDeps, sessionId, shipId);
    return;
  }
  const tested = await endMergeIfNotRelayed(deps.dispatchDeps, sessionId, shipId, () =>
    testMerge(deps.dispatchDeps, target, { expectedShipId: shipId }),
  );
  if (!isActiveShip(deps, sessionId, shipId)) return;
  if (tested.kind === 'conflict' && tested.conflict.baseSha === caughtUp.baseSha) {
    markMainCatchUpStuck(deps, sessionId, tested.conflict.files.join(', '));
    releaseShippingLock(deps.dispatchDeps, sessionId, shipId);
    return;
  }
  if (tested.kind === 'conflict') {
    await endMergeIfNotRelayed(deps.dispatchDeps, sessionId, shipId, () =>
      handBackForMainCatchUp(deps.dispatchDeps, target, tested.conflict),
    );
    return;
  }
  clearMainCatchUp(deps, sessionId);
  await relayShipTurn(deps.dispatchDeps, sessionId, shipId);
}

const SHIP_TURN_STOPPED = '合并回合被中止';

function settleStoppedMerge(deps: OarWorkerDispatchDeps, sessionId: string): boolean {
  const row = deps.db
    .select({ ship: session.ship, runEpoch: session.runEpoch })
    .from(session)
    .where(eq(session.id, sessionId))
    .get();
  if (row?.ship == null || !isMerging(row.ship)) return false;
  const stage = mergeConflictOf(deps.db, sessionId)?.state;
  if (row.ship.state === 'shipping' && stage !== 'handing_back' && stage !== 'caught_up') {
    const settled = settleOarSessionShipIfPending({
      ...deps,
      sessionId,
      runEpoch: row.runEpoch,
      terminalStatus: 'disposed',
    });
    if (settled === null) {
      endMerge(
        deps,
        sessionId,
        taskShipSchema.parse({
          state: 'failed',
          ...(row.ship.target !== undefined ? { target: row.ship.target } : {}),
          ...(row.ship.ownerMessageId !== undefined
            ? { ownerMessageId: row.ship.ownerMessageId }
            : {}),
          reason: SHIP_TURN_STOPPED,
          at: nowMs(),
        }),
      );
    }
  } else {
    clearMainCatchUp(deps, sessionId);
    endMerge(deps, sessionId);
  }
  return true;
}

export function endMergeOfStoppedSession(deps: OarWorkerDispatchDeps, sessionId: string): void {
  if (settleStoppedMerge(deps, sessionId)) {
    advanceMergeQueueOfSession(deps, sessionId);
  }
}

export function settleOarSessionShipIfPending(input: {
  db: Db;
  store: OarStreamStore;
  hub?: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined;
  sessionId: string;
  runEpoch: number;
  terminalStatus: 'completed' | 'failed' | 'disposed';
}): TaskShip | null {
  const row = input.db.select().from(session).where(eq(session.id, input.sessionId)).get();
  if (row?.ship?.state !== 'shipping') return null;

  const metadata = input.store.readSessionMetadata(input.sessionId);
  const pendingShip = metadata?.pendingShip ?? null;
  if (pendingShip === null) return null;
  const shipFollowup = input.db
    .select({ state: oarSessionFollowup.state, targetEpoch: oarSessionFollowup.targetEpoch })
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, input.sessionId),
        eq(oarSessionFollowup.clientMessageId, shipClientMessageId(pendingShip.shipId)),
      ),
    )
    .get();
  const shipRunEpoch =
    (shipFollowup?.state === 'resuming' || shipFollowup?.state === 'delivered') &&
    shipFollowup.targetEpoch !== null
      ? shipFollowup.targetEpoch
      : null;
  if (shipRunEpoch === null || input.runEpoch !== shipRunEpoch) return null;
  const records = input.store.readAll(input.sessionId);
  const receipt = latestEpochReceipt(records, input.runEpoch);
  const assistantText = latestAssistantTextForEpoch(records, input.runEpoch);
  const errorText = latestErrorTextForEpoch(records, input.runEpoch);
  const prUrls = [...assistantText.matchAll(new RegExp(PR_URL_RE.source, 'gi'))].map((m) =>
    m[0].replace(/[.,;!?]+$/, ''),
  );
  const prUrl = prUrls[0];
  const at = nowMs();

  let settled: TaskShip;
  const changedExtras = (receipt?.additionalReceipts ?? []).filter(
    (extra) => extra.reason !== 'no_changes' && (extra.ahead > 0 || extra.ship !== undefined),
  );
  if (changedExtras.length > 0 && receipt !== null) {
    const pickPrForRepo = (repoLabel: string): string | undefined => {
      const lower = repoLabel.toLowerCase();
      return prUrls.find((url) => url.toLowerCase().includes(lower));
    };
    const primaryLabel = receipt.repo ?? 'default';
    const primaryChanged =
      receipt.reason !== 'no_changes' && (receipt.ahead > 0 || receipt.ship !== undefined);
    const entries: { label: string; ok: boolean; prUrl?: string; text: string }[] = [];
    if (primaryChanged) {
      const primaryPr = receipt.ship?.prUrl ?? pickPrForRepo(primaryLabel) ?? prUrl;
      const ok = receipt.ship?.state === 'shipped' || (primaryPr !== undefined && receipt.pushed);
      entries.push({
        label: primaryLabel,
        ok,
        ...(primaryPr !== undefined ? { prUrl: primaryPr } : {}),
        text: ok
          ? `${primaryLabel} shipped${primaryPr ? ` (${primaryPr})` : ''}`
          : `${primaryLabel} unmerged (${receipt.ship?.reason ?? receipt.detail ?? receipt.reason ?? 'failed'})`,
      });
    }
    for (const extra of changedExtras) {
      const extraPr = extra.ship?.prUrl ?? pickPrForRepo(extra.repo);
      const ok = extra.ship?.state === 'shipped' || (extraPr !== undefined && extra.pushed);
      entries.push({
        label: extra.repo,
        ok,
        ...(extraPr !== undefined ? { prUrl: extraPr } : {}),
        text: ok
          ? `${extra.repo} shipped${extraPr ? ` (${extraPr})` : ''}`
          : `${extra.repo} unmerged (${extra.ship?.reason ?? extra.detail ?? extra.reason ?? 'failed'})`,
      });
    }
    const allOk = entries.every((e) => e.ok);
    const anyOk = entries.some((e) => e.ok);
    const summaryPrefix = allOk
      ? 'All repositories shipped'
      : anyOk
        ? 'Partial ship'
        : 'Ship failed';
    const summary = `${summaryPrefix}: ${entries.map((e) => e.text).join('; ')}`.slice(0, 2000);
    const firstPr = entries.find((e) => e.prUrl !== undefined)?.prUrl ?? prUrl;
    settled = taskShipSchema.parse({
      state: allOk ? 'shipped' : 'failed',
      target: pendingShip.targetBranch,
      ...(receipt.headSha !== null ? { headSha: receipt.headSha } : {}),
      ...(firstPr !== undefined ? { prUrl: firstPr } : {}),
      reason: summary,
      at,
    });
  } else if (receipt?.ship !== undefined) {
    if (receipt.ship.state === 'shipped') {
      settled = taskShipSchema.parse({
        ...receipt.ship,
        ...(prUrl !== undefined && receipt.ship.prUrl === undefined ? { prUrl } : {}),
        at: receipt.ship.at || at,
      });
    } else if (prUrl !== undefined && receipt.pushed) {
      // Push to protected base branch was rejected, task branch was pushed, and forge PR opened!
      const reason = (assistantText || receipt.ship.reason || '').slice(0, 2000) || undefined;
      settled = taskShipSchema.parse({
        state: 'shipped',
        target: receipt.ship.target ?? receipt.branch,
        ...(receipt.headSha ? { headSha: receipt.headSha } : {}),
        prUrl,
        ...(reason !== undefined ? { reason } : {}),
        at,
      });
    } else {
      const reason = (
        assistantText !== '' &&
        (receipt.ship.reason === undefined || receipt.ship.reasonCode === 'direct_push_failed')
          ? assistantText
          : receipt.ship.reason || assistantText || errorText || '合并未完成'
      ).slice(0, 2000);
      settled = taskShipSchema.parse({
        state: 'failed',
        ...(receipt.ship.reasonCode !== undefined ? { reasonCode: receipt.ship.reasonCode } : {}),
        ...(receipt.ship.target !== undefined ? { target: receipt.ship.target } : {}),
        ...(receipt.ship.headSha !== undefined ? { headSha: receipt.ship.headSha } : {}),
        reason,
        ...(receipt.ship.detail !== undefined ? { detail: receipt.ship.detail } : {}),
        at,
      });
    }
  } else if (input.terminalStatus === 'completed' && prUrl !== undefined) {
    const sessionBranch = metadata?.workspace?.branch ?? taskBranchForSession(input.sessionId);
    settled = taskShipSchema.parse({
      state: 'shipped',
      ...(pendingShip?.targetBranch ? { target: sessionBranch } : {}),
      prUrl,
      ...(assistantText ? { reason: assistantText.slice(0, 2000) } : {}),
      at,
    });
  } else {
    if (input.terminalStatus === 'disposed' && receipt === null && errorText === '') {
      // warm_idle -> disposed after an already-settled turn would have row.ship !== 'shipping',
      // unless stopped mid-ship:
      settled = taskShipSchema.parse({
        state: 'failed',
        ...(pendingShip?.targetBranch ? { target: pendingShip.targetBranch } : {}),
        reason: (errorText || assistantText || SHIP_TURN_STOPPED).slice(0, 2000),
        at,
      });
    } else {
      settled = taskShipSchema.parse({
        state: 'failed',
        ...(pendingShip?.targetBranch ? { target: pendingShip.targetBranch } : {}),
        reason: (
          errorText ||
          assistantText ||
          receipt?.detail ||
          '合并未完成，目标分支未更新'
        ).slice(0, 2000),
        at,
      });
    }
  }

  const finalShip =
    row.ship.ownerMessageId !== undefined && settled.ownerMessageId === undefined
      ? taskShipSchema.parse({ ...settled, ownerMessageId: row.ship.ownerMessageId })
      : settled;
  input.db
    .update(session)
    .set({ ship: finalShip, updatedAt: at })
    .where(eq(session.id, input.sessionId))
    .run();
  if (metadata !== null) {
    input.store.writeSessionMetadata(input.sessionId, {
      ...metadata,
      pendingShip: null,
    });
  }

  publishLinkedTodoForSession(input.db, input.hub, input.sessionId);
  return finalShip;
}
