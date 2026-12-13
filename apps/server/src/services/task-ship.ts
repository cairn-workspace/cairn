import {
  type GitReceipt,
  latestGitReceipt,
  type OarWorkerShipSpec,
  type StreamRecord,
  type TaskAutoShip,
  type TaskAutoShipSetter,
  type TaskShip,
  type TaskShipConflictReason,
  taskAutoShipSchema,
  taskShipSchema,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { oarSessionFollowup, project, session, todo } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import type { TeamStreamHub } from './events.js';
import type { OarStreamStore } from './oar-stream-store.js';
import { type OarWorkerDispatchDeps, relayOarWorkerInput } from './oar-worker-dispatch.js';
import { toTodoRecord } from './todo-read.js';

const RUNNING_STATUSES = new Set<string>([
  'opening',
  'active',
  'stopping',
  'waiting_approval',
  'waiting_question',
]);

const PR_URL_RE = new RegExp(
  `${['ht', 'tps?://'].join('')}[^\\s<>()"'\`]+\\/(?:pull|pulls|merge_requests)\\/\\d+`,
  'i',
);

const NEGATED_AUTO_SHIP_RE =
  /(?:不要|别|勿|禁止|取消|关闭)\s*(?:直接|自动)?\s*(?:合并|合入|合进|merge|ship)|\b(?:don'?t|do\s+not|never|disable|turn\s+off|no)\s+(?:auto[\s-]?(?:merge|ship)|(?:merge|ship)\s+(?:automatically|when\s+done))\b/i;

const EXPLICIT_AUTO_SHIP_RE =
  /(?:做完|完成后|写完|改完|修完|修好后|测试通过后|验证通过后|通过后|跑通后|结束后|搞定后)\s*(?:直接|自动|就)?\s*(?:合并|合入|合进|提交并合并|merge|ship)|(?:直接|自动)\s*(?:合并|合入|合进)|\bauto[\s-]?(?:merge|ship)\b|\b(?:merge|ship)\b[^.!?\n]{0,32}\b(?:when\s+done|once\s+done|automatically|as\s+soon\s+as\s+(?:it'?s\s+|they'?re\s+)?(?:done|green|passing)|if\s+(?:tests?|checks?|ci|gate)\s+pass)\b/i;

export function userMessageRequestsAutoShip(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed === '') return false;
  if (NEGATED_AUTO_SHIP_RE.test(trimmed)) return false;
  return EXPLICIT_AUTO_SHIP_RE.test(trimmed);
}

export function setOarSessionAutoShip(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId' | 'hub'>,
  sessionId: string,
  input: {
    enabled: boolean;
    setBy: TaskAutoShipSetter;
    userMessage?: string | null;
    disabledReason?: string | null;
  },
): TaskAutoShip {
  const row = deps.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (!row || row.teamId !== deps.teamId) {
    throw notFound(`OAR session ${sessionId}`);
  }
  if (row.kind !== 'worker') {
    throwShipConflict(
      'not-a-project-task',
      'Only project task worker sessions support auto-merge.',
    );
  }
  if (input.enabled) {
    // Paseo git policy: auto-merge can only be enabled before shipping starts or completes.
    if (row.ship?.state === 'shipping') {
      throwShipConflict('already-shipping', 'This task is already shipping.');
    }
    if (row.ship?.state === 'shipped') {
      throw new HttpError(409, 'This task is already shipped.', 'already-shipped');
    }
    if (input.setBy === 'coordinator' && !userMessageRequestsAutoShip(input.userMessage)) {
      throw new HttpError(
        403,
        'Coordinator may enable auto-merge only when the user explicitly asked for it.',
        'auto-ship-not-requested',
      );
    }
  }
  const at = nowMs();
  const nextAutoShip = taskAutoShipSchema.parse({
    enabled: input.enabled,
    setBy: input.setBy,
    setAt: at,
    ...(!input.enabled && input.disabledReason?.trim()
      ? { disabledReason: input.disabledReason.trim().slice(0, 500) }
      : {}),
  });
  deps.db
    .update(session)
    .set({ autoShip: nextAutoShip, updatedAt: at })
    .where(eq(session.id, sessionId))
    .run();
  publishLinkedTodoForSession(deps.db, deps.hub, sessionId);
  return nextAutoShip;
}

export function evaluateAutoShipGate(input: {
  records: readonly StreamRecord[];
  runEpoch: number;
  terminalStatus: 'completed' | 'failed' | 'disposed';
  receipt: GitReceipt | null;
}): { ok: true } | { ok: false; reason: string } {
  const errorText = latestErrorTextForEpoch(input.records, input.runEpoch);
  if (input.terminalStatus !== 'completed') {
    return {
      ok: false,
      reason: (errorText || `任务状态为 ${input.terminalStatus}，未自动合并`).slice(0, 500),
    };
  }
  if (errorText !== '') {
    return { ok: false, reason: errorText.slice(0, 500) };
  }
  const receipt = input.receipt;
  if (
    receipt === null ||
    receipt.headSha === null ||
    receipt.reason === 'no_changes' ||
    (receipt.ahead === 0 && receipt.ship === undefined)
  ) {
    return { ok: false, reason: '没有可合并的提交，未自动合并' };
  }
  if (receipt.ship?.state === 'failed') {
    return {
      ok: false,
      reason: (receipt.ship.reason || '合并门禁未通过').slice(0, 500),
    };
  }
  return { ok: true };
}

export async function triggerAutoShipOnTaskDone(
  deps: OarWorkerDispatchDeps,
  input: {
    sessionId: string;
    runEpoch: number;
    terminalStatus: 'completed' | 'failed' | 'disposed';
  },
): Promise<{ action: 'noop' | 'shipped' | 'gate_failed'; shipId?: string; reason?: string }> {
  const row = deps.db.select().from(session).where(eq(session.id, input.sessionId)).get();
  if (!row || row.teamId !== deps.teamId || row.kind !== 'worker') {
    return { action: 'noop' };
  }
  if (row.autoShip?.enabled !== true) {
    return { action: 'noop' };
  }
  if (row.ship?.state === 'shipping' || row.ship?.state === 'shipped') {
    return { action: 'noop' };
  }

  const records = deps.store.readAll(input.sessionId);
  const receipt = latestGitReceipt(records);
  const gate = evaluateAutoShipGate({
    records,
    runEpoch: input.runEpoch,
    terminalStatus: input.terminalStatus,
    receipt,
  });

  if (!gate.ok) {
    const at = nowMs();
    const failedShip = taskShipSchema.parse({
      state: 'failed',
      ...(receipt?.headSha ? { headSha: receipt.headSha } : {}),
      reason: gate.reason,
      at,
    });
    const disabledAutoShip = taskAutoShipSchema.parse({
      enabled: false,
      setBy: row.autoShip.setBy,
      setAt: at,
      disabledReason: gate.reason,
    });
    deps.db
      .update(session)
      .set({ ship: failedShip, autoShip: disabledAutoShip, updatedAt: at })
      .where(eq(session.id, input.sessionId))
      .run();
    publishLinkedTodoForSession(deps.db, deps.hub, input.sessionId);
    return { action: 'gate_failed', reason: gate.reason };
  }

  try {
    const { shipId } = await startOarSessionShip(deps, input.sessionId);
    return { action: 'shipped', shipId };
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    const at = nowMs();
    const failedShip = taskShipSchema.parse({
      state: 'failed',
      ...(receipt?.headSha ? { headSha: receipt.headSha } : {}),
      reason,
      at,
    });
    const disabledAutoShip = taskAutoShipSchema.parse({
      enabled: false,
      setBy: row.autoShip.setBy,
      setAt: at,
      disabledReason: reason,
    });
    deps.db
      .update(session)
      .set({ ship: failedShip, autoShip: disabledAutoShip, updatedAt: at })
      .where(eq(session.id, input.sessionId))
      .run();
    publishLinkedTodoForSession(deps.db, deps.hub, input.sessionId);
    return { action: 'gate_failed', reason };
  }
}

export function shipClientMessageId(shipId: string): string {
  return `ship-${shipId}`;
}

export function buildDefaultShipPrompt(input: {
  repoKind: 'github' | 'local';
  taskBranch: string;
  baseBranch: string;
}): string {
  if (input.repoKind === 'local') {
    return [
      `Ship the changes on branch \`${input.taskBranch}\` into the local repository's base branch \`${input.baseBranch}\`:`,
      `1. Commit any uncommitted task changes in your current worktree.`,
      `2. Run \`git fetch origin\`. If \`origin/${input.baseBranch}\` has new commits (\`git rev-list --count HEAD..origin/${input.baseBranch}\` > 0), rebase onto \`origin/${input.baseBranch}\`, resolving any conflicts while keeping both sides' intent, and rerun the tests your change touched.`,
      `3. Leave your worktree clean at the final commit on \`${input.taskBranch}\` and summarize the merge readiness. Never cd into or modify the owner's checkout outside your worktree, and never force-push; Cairn's local merge landing will atomically merge your commit into \`${input.baseBranch}\` when the owner's checkout is clean (or refuse without changing anything when dirty).`,
    ].join('\n');
  }
  return [
    `Ship the changes on branch \`${input.taskBranch}\` into base branch \`${input.baseBranch}\`:`,
    `1. Commit any uncommitted task changes in your current worktree.`,
    `2. Run \`git fetch origin\`. If \`origin/${input.baseBranch}\` has commits ahead of HEAD (\`git rev-list --count HEAD..origin/${input.baseBranch}\` > 0), rebase onto \`origin/${input.baseBranch}\`, resolve any conflicts keeping both sides' intent, and rerun the tests your change touched.`,
    `3. Push HEAD directly to the base branch without force: \`git push --no-force origin HEAD:refs/heads/${input.baseBranch}\`. This is an explicit owner Ship action—run this direct push yourself; do not divert to a separate push-queue or CI-queue script unless a custom project ship instruction asks for it.`,
    `4. Only if the remote explicitly rejects pushing to \`${input.baseBranch}\` (for example protected branch or failing checks), push the task branch \`${input.taskBranch}\` without force (if a rebase diverged \`${input.taskBranch}\` from \`origin/${input.taskBranch}\`, run \`git merge -s ours origin/${input.taskBranch}\` first so \`git push --no-force origin HEAD:refs/heads/${input.taskBranch}\` fast-forwards without force), open a pull request when the forge allows (and print its URL), and clearly report why direct push to \`${input.baseBranch}\` was rejected.`,
    `5. Never force-push.`,
  ].join('\n');
}

export function buildShipTurnPrompt(input: {
  shipInstruction: string | null | undefined;
  repoKind: 'github' | 'local';
  taskBranch: string;
  baseBranch: string;
}): { prompt: string; customInstruction: boolean } {
  const custom = input.shipInstruction?.trim() ?? '';
  if (custom !== '') {
    return { prompt: custom, customInstruction: true };
  }
  return {
    prompt: buildDefaultShipPrompt({
      repoKind: input.repoKind,
      taskBranch: input.taskBranch,
      baseBranch: input.baseBranch,
    }),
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
  return chunks.join('').trim();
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

export async function startOarSessionShip(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
): Promise<{ shipId: string }> {
  const row = deps.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (!row || row.teamId !== deps.teamId) {
    throw notFound(`OAR session ${sessionId}`);
  }
  if (row.kind !== 'worker') {
    throwShipConflict('not-a-project-task', 'Only project task worker sessions can be shipped.');
  }

  if (row.ship?.state === 'shipping') {
    throwShipConflict('already-shipping', 'This task is already shipping.');
  }

  const inflightFollowups = deps.db
    .select({ id: oarSessionFollowup.id })
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, sessionId),
        inArray(oarSessionFollowup.state, ['relayed', 'resuming']),
      ),
    )
    .all();
  if (RUNNING_STATUSES.has(row.status) || inflightFollowups.length > 0) {
    throwShipConflict('session-running', 'Wait for the current turn to finish before shipping.');
  }

  const metadata = deps.store.readSessionMetadata(sessionId);
  const linkedTodo = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, deps.teamId)))
    .get();
  const projectId = metadata?.projectId ?? linkedTodo?.projectId ?? null;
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

  if (
    receipt === null ||
    receipt.headSha === null ||
    receipt.reason === 'no_changes' ||
    (receipt.ahead === 0 && receipt.ship === undefined) ||
    (row.ship?.state === 'shipped' &&
      row.ship.headSha === receipt.headSha &&
      row.ship.prUrl === undefined)
  ) {
    throwShipConflict('nothing-to-ship', 'Task has no unshipped commits.');
  }

  const targetBranch = projectRow.baseBranch?.trim() || workspace.baseBranch?.trim() || 'main';
  const taskBranch = receipt.branch || `cairn/task-${sessionId}`;
  const shipId = `ship_${newRecordId()}`;
  const at = nowMs();
  const { prompt, customInstruction } = buildShipTurnPrompt({
    shipInstruction: projectRow.shipInstruction,
    repoKind: workspace.repoKind,
    taskBranch,
    baseBranch: targetBranch,
  });

  const shippingState: TaskShip = taskShipSchema.parse({
    state: 'shipping',
    target: targetBranch,
    at,
  });
  const shipSpec: OarWorkerShipSpec = {
    shipId,
    targetBranch,
    customInstruction,
  };

  deps.db
    .update(session)
    .set({ ship: shippingState, updatedAt: at })
    .where(eq(session.id, sessionId))
    .run();
  deps.store.writeSessionMetadata(sessionId, {
    ...(metadata ?? {}),
    pendingShip: { ...shipSpec, startedAt: at },
  });
  publishLinkedTodoForSession(deps.db, deps.hub, sessionId);

  try {
    await relayOarWorkerInput(
      deps,
      sessionId,
      {
        text: prompt,
        clientMessageId: shipClientMessageId(shipId),
      },
      { origin: 'coordinator' },
    );
  } catch (error) {
    deps.db
      .update(session)
      .set({ ship: row.ship ?? null, updatedAt: nowMs() })
      .where(eq(session.id, sessionId))
      .run();
    deps.store.writeSessionMetadata(sessionId, {
      ...(metadata ?? {}),
      pendingShip: null,
    });
    publishLinkedTodoForSession(deps.db, deps.hub, sessionId);
    throw error;
  }

  return { shipId };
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
  const prMatch = PR_URL_RE.exec(assistantText);
  const prUrl = prMatch ? prMatch[0].replace(/[.,;!?]+$/, '') : undefined;
  const at = nowMs();

  let settled: TaskShip;
  if (receipt?.ship !== undefined) {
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
        (receipt.ship.reason === undefined ||
          receipt.ship.reason.startsWith('未能直接推送到') ||
          receipt.ship.reason.startsWith('Failed to push'))
          ? assistantText
          : receipt.ship.reason || assistantText || errorText || '合并未完成'
      ).slice(0, 2000);
      settled = taskShipSchema.parse({
        state: 'failed',
        ...(receipt.ship.target !== undefined ? { target: receipt.ship.target } : {}),
        ...(receipt.ship.headSha !== undefined ? { headSha: receipt.ship.headSha } : {}),
        reason,
        at,
      });
    }
  } else if (input.terminalStatus === 'completed' && prUrl !== undefined) {
    settled = taskShipSchema.parse({
      state: 'shipped',
      ...(pendingShip?.targetBranch ? { target: `cairn/task-${input.sessionId}` } : {}),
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
        reason: (errorText || assistantText || '合并回合被中止').slice(0, 2000),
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

  const nextAutoShip =
    row.autoShip?.enabled === true
      ? taskAutoShipSchema.parse({
          enabled: false,
          setBy: row.autoShip.setBy,
          setAt: at,
          ...(settled.state === 'failed' && settled.reason !== undefined
            ? { disabledReason: settled.reason.slice(0, 500) }
            : {}),
        })
      : row.autoShip;

  input.db
    .update(session)
    .set({ ship: settled, autoShip: nextAutoShip, updatedAt: at })
    .where(eq(session.id, input.sessionId))
    .run();
  if (metadata !== null) {
    input.store.writeSessionMetadata(input.sessionId, {
      ...metadata,
      pendingShip: null,
    });
  }

  // Ensure a finished task whose ship turn failed remains in `done` phase so the owner can retry Ship.
  const todoRow = input.db.select().from(todo).where(eq(todo.latestBuildId, input.sessionId)).get();
  if (todoRow?.hasChanges && todoRow.phase !== 'done') {
    input.db
      .update(todo)
      .set({ phase: 'done', phaseAt: at, v: todoRow.v + 1 })
      .where(eq(todo.id, todoRow.id))
      .run();
  }
  publishLinkedTodoForSession(input.db, input.hub, input.sessionId);
  return settled;
}
