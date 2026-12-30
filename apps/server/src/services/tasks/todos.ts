import type {
  Phase,
  RouteOverride,
  TaskRequest,
  TodoMode,
  TodoOutputKind,
  TodoRecord,
  TodoSection,
  TodoSourceKind,
  TurnOrigin,
} from '@cairn/shared';
import {
  canMoveTodoProject,
  DONE_ANNOUNCEMENT,
  derivePlaceholderTitle,
  isRegisteredMachine,
  OAR_TASK_ENDED_REASON,
  orchestrationSourceRef,
  PLACEHOLDER_TITLE_FALLBACK,
  renderTaskText,
  runnerOsOf,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import {
  sortArchivedTodosDesc,
  sortTodosByRecencyDesc,
  sortTodosForQueue,
} from '@cairn/shared/recency-order';
import { and, asc, eq, inArray, isNotNull, isNull, max, min } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { withCommitEffects } from '../../db/commit-effects.js';
import {
  build,
  machine,
  memoryCorrection,
  message,
  schedule,
  todo,
  todoGithubLabel,
  todoTransition,
} from '../../db/schema.js';
import { userTokenOrNull } from '../../integrations/github-connection.js';
import {
  assertGithubLabelsInProject,
  correctionFromGithubLabels,
  todoGithubLabelIds,
} from '../../integrations/github-labels.js';
import {
  notifyTodo,
  retireEntityNotifications,
} from '../../integrations/notifications/notifications.js';
import { retireTodoPushState } from '../../integrations/notifications/push.js';
import { conflict, HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { t } from '../../lib/ui.js';
import { retireTodoDeliverables } from '../../machines/machine-deliverables.js';
import { insertGateAnnouncement } from '../../runtime/conversations/transcript.js';
import { projectOfTodo } from '../../state/projects/git.js';
import { isPersonalSpace } from '../../state/projects/project-scope.js';
import { assertProjectWritable } from '../../state/projects/project-writable.js';
import {
  ARCHIVED_SCHEDULE_PAUSE_REASON,
  pauseTodoSchedule,
} from '../../state/schedules/schedules.js';
import { TeamStreamHub } from '../../system/events.js';
import { reconcileOwners } from '../../system/owner.js';
import {
  closeMergeCardsForSession,
  closeTaskCardsForSession,
  hasPendingTaskCard,
} from '../coordinator/coordinator-question-store.js';
import { dropHeldUpdatesForTodos } from '../coordinator/holding-updates.js';
import { triggerChiefWakes } from '../coordinator/service.js';
import { wakeTodoIdsFromPrompt } from '../coordinator/wake-state.js';
import { removeChiefWatchesForTodos } from '../coordinator/watch-store.js';
import { clearPendingScopeWait, releaseWorkerScopeLease } from '../oar/worker-scope-leases.js';
import {
  cancelQuotaWaitControl,
  cancelQuotaWaitControlsForTodo,
  TERMINAL_QUOTA_PHASES,
} from '../providers/quota-classifier.js';
import { includingArchived } from './active-records.js';
import { assertPhaseTransition, canManualMovePhase, canTransitionPhase } from './phase.js';
import { applyTodoArchiveCleanupInTx } from './todo-archive-cleanup.js';
import {
  deleteTodosByIds,
  type TransitionTodoPhaseParams,
  transitionTodoPhase,
  type WriteTodoPhaseParams,
  type WriteTodoPhaseTarget,
  writeTodoPhase,
} from './todo-writers.js';

export {
  deleteTodosByIds,
  type TransitionTodoPhaseParams,
  transitionTodoPhase,
  type WriteTodoPhaseParams,
  type WriteTodoPhaseTarget,
  writeTodoPhase,
};

import {
  abandonsQuestions,
  childrenOfTodo,
  getTodoRow as getRow,
  getTodo,
  type TodoDeps,
  type TodoRecordOptions,
  type TodoRow,
  toTodoRecords,
} from './todo-read.js';

export {
  abandonsQuestions,
  childrenOfTodo,
  getTodo,
  type TodoDeps,
  type TodoRecordOptions,
  type TodoRow,
  toTodoRecords,
};

function notifyPhaseEntry(
  deps: TodoDeps,
  record: TodoRecord,
  from: Phase,
  to: Phase,
  options: {
    silentSettleThreadId?: string;
    silentNotification?: boolean;
    adoptedWakeStepId?: string;
    skipOwnerNotify?: boolean;
  } = {},
): void {
  if (from === to) return;
  if (to === 'done' && options.silentNotification !== true) {
    notifyTodo(deps, record, 'todo_done');
  }
  const reconcileOpts = {
    ...(options.adoptedWakeStepId !== undefined
      ? { adoptedWakeStepId: options.adoptedWakeStepId }
      : {}),
    ...(options.skipOwnerNotify === true ? { skipOwnerNotify: true } : {}),
  };
  reconcileOwners(
    deps,
    [record.id],
    Object.keys(reconcileOpts).length > 0 ? reconcileOpts : undefined,
  );
  triggerChiefWakes(deps, record, to, options);
}

function archiveWithPhase(
  row: Pick<TodoRow, 'phase' | 'archivedAt'>,
  to: Phase,
  at: number,
): Partial<Pick<TodoRow, 'archivedAt'>> {
  if (to === 'closed') return row.archivedAt === null ? { archivedAt: at } : {};
  return row.phase === 'closed' ? { archivedAt: null } : {};
}

export function setTodoArchived(deps: TodoDeps, id: string, archived: boolean): TodoRecord | null {
  const row = getRow(deps, id);
  if (!row) return null;
  if (row.projectId !== null) assertProjectWritable(deps.db, row.teamId, row.projectId);
  if (!archived && row.phase === 'closed') return setTodoPhase(deps, id, 'todo');
  if ((row.archivedAt !== null) === archived) return getTodo(deps, id);
  const record = withCommitEffects(deps, (txDeps) => {
    const at = nowMs();
    txDeps.db
      .update(todo)
      .set({ archivedAt: archived ? at : null, v: row.v + 1 })
      .where(eq(todo.id, id))
      .run();
    if (archived) {
      applyTodoArchiveCleanupInTx(txDeps, row, at);
    }
    reconcileOwners(txDeps, [id]);
    return getTodo(txDeps, id);
  });
  if (archived) dropHeldUpdatesForTodos(deps.db, [id]);
  if (record) deps.hub.publishTodoDoc(record.teamId, record);
  return record;
}

export function archiveSupersededTodo(
  deps: Pick<TodoDeps, 'db' | 'user' | 'convHub'> & { hub?: TodoDeps['hub'] | undefined },
  id: string,
  supersededById: string,
): TodoRecord | null {
  const row = getRow(deps, id);
  if (!row || row.archivedAt !== null || row.supersededBy !== null) return null;
  const txInput: TodoDeps = {
    ...deps,
    hub: deps.hub ?? new TeamStreamHub(),
  };
  const record = withCommitEffects(txInput, (txDeps) => {
    const at = nowMs();
    const res = txDeps.db
      .update(todo)
      .set({
        supersededBy: supersededById,
        archivedAt: at,
        v: row.v + 1,
      })
      .where(and(eq(todo.id, id), isNull(todo.archivedAt), isNull(todo.supersededBy)))
      .run();
    if (res.changes === 0) return null;
    applyTodoArchiveCleanupInTx(txDeps, row, at);
    reconcileOwners(txDeps, [id]);
    return getTodo(txDeps, id);
  });
  if (!record) return null;
  dropHeldUpdatesForTodos(deps.db, [id]);
  deps.hub?.publishTodoDoc(record.teamId, record);
  return record;
}

export type TodoSectionFilter = TodoSection | 'active';

export function isActiveTodoSection(section: TodoSection | null | undefined): boolean {
  return (
    section === 'needs_input' ||
    section === 'working' ||
    section === 'up_next' ||
    section === 'failed'
  );
}

export function listTodos(
  deps: TodoDeps,
  filter: {
    teamId?: string;
    projectId?: string;
    archived?: boolean;
    section?: TodoSectionFilter;
  } = {},
): TodoRecord[] {
  const conds = [
    filter.archived === true ? isNotNull(todo.archivedAt) : isNull(todo.archivedAt),
    filter.teamId !== undefined ? eq(todo.teamId, filter.teamId) : undefined,
    filter.projectId !== undefined ? eq(todo.projectId, filter.projectId) : undefined,
  ].filter((c) => c !== undefined);
  const rows = deps.db
    .select()
    .from(todo)
    .where(and(...conds, includingArchived()))
    .orderBy(asc(todo.seqNum))
    .all();
  const records = toTodoRecords(deps, rows);
  if (filter.archived === true) {
    const sortedArchived = sortArchivedTodosDesc(records);
    if (filter.section === undefined) return sortedArchived;
    if (filter.section === 'active') {
      return sortedArchived.filter((record) => isActiveTodoSection(record.section));
    }
    if (filter.section === 'resolved') {
      return sortedArchived.filter((record) => !isActiveTodoSection(record.section));
    }
    return sortedArchived.filter((record) => record.section === filter.section);
  }
  if (filter.section === undefined) return records;
  if (filter.section === 'active') {
    return records.filter((record) => isActiveTodoSection(record.section));
  }
  if (filter.section === 'resolved') {
    return sortTodosByRecencyDesc(records.filter((record) => !isActiveTodoSection(record.section)));
  }
  if (filter.section === 'up_next') {
    return sortTodosForQueue(records.filter((record) => record.section === 'up_next'));
  }
  return sortTodosByRecencyDesc(records.filter((record) => record.section === filter.section));
}

export function createTodo(
  deps: TodoDeps,
  input: Parameters<typeof createAutonomousTodo>[1],
): TodoRecord {
  return createAutonomousTodo(
    { ...deps, githubWriteTokenForRepo: (teamId) => userTokenOrNull(deps, teamId) },
    input,
  );
}

function assertUsableTeamMachine(db: Pick<Db, 'select'>, teamId: string, machineId: string) {
  const owned = db
    .select({
      id: machine.id,
      name: machine.name,
      kind: machine.kind,
      online: machine.online,
      lastSeenAt: machine.lastSeenAt,
      capabilities: machine.capabilities,
    })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (owned === undefined || !isRegisteredMachine(owned)) {
    throw notFound(`machine ${machineId}`);
  }
  return owned;
}

function assertCreatableRouteOverride(
  db: Pick<Db, 'select'>,
  teamId: string,
  routeOverride: RouteOverride | undefined,
): void {
  const overrideMachineId = routeOverride?.machineId;
  if (overrideMachineId === undefined) return;
  const owned = assertUsableTeamMachine(db, teamId, overrideMachineId);
  const requiredOs = routeOverride?.requiredCapabilities?.os;
  if (requiredOs !== undefined && runnerOsOf(owned.capabilities) !== requiredOs) {
    throw conflict(`machine ${owned.name} does not match platform ${requiredOs}`);
  }
}

export function createAutonomousTodo(
  deps: TodoDeps,
  input: {
    teamId: string;
    projectId: string | null;
    title: string;
    spec: string;
    githubLabelIds?: string[];
    correctionRequired?: boolean;
    createdBy: string | null;
    ownerId: string | null;
    sourceKind?: TodoSourceKind;
    sourceRef?: string;
    turnOrigin?: TurnOrigin;
    issueState?: 'open' | 'closed';
    orchestration?: { threadId: string };
    output?: TodoOutputKind;
    mode?: TodoMode;
    userSpecAttachmentIds?: string[];
    request?: TaskRequest;
    orderFirst?: boolean;
    routeOverride?: RouteOverride;
    publish?: boolean;
  },
): TodoRecord {
  const { db, hub } = deps;
  const githubLabelIds = [...new Set(input.githubLabelIds ?? [])];
  if (input.projectId !== null) {
    assertGithubLabelsInProject(db, input.projectId, githubLabelIds);
  } else if (githubLabelIds.length > 0) {
    throw new HttpError(400, 'github labels require a project');
  }
  assertCreatableRouteOverride(db, input.teamId, input.routeOverride);
  const seqRow = db
    .select({ n: max(todo.seqNum) })
    .from(todo)
    .where(and(eq(todo.teamId, input.teamId), includingArchived()))
    .get();
  const seqNum = (seqRow?.n ?? 0) + 1;
  const orderRow = db
    .select({ n: input.orderFirst === true ? min(todo.orderIndex) : max(todo.orderIndex) })
    .from(todo)
    .where(
      and(
        eq(todo.teamId, input.teamId),
        input.projectId === null ? isNull(todo.projectId) : eq(todo.projectId, input.projectId),
        inArray(todo.phase, ['todo', 'queued']),
        isNull(todo.archivedAt),
      ),
    )
    .get();
  const now = nowMs();
  const id = newRecordId();
  const title =
    input.title.trim() || derivePlaceholderTitle(input.spec) || PLACEHOLDER_TITLE_FALLBACK;
  db.transaction((tx) => {
    tx.insert(todo)
      .values({
        id,
        teamId: input.teamId,
        projectId: input.projectId,
        title,
        spec: input.spec,
        correctionRequired:
          input.correctionRequired ?? correctionFromGithubLabels(db, githubLabelIds),
        phase: 'todo',
        phaseAt: now,
        seqNum,
        orderIndex: input.orderFirst === true ? (orderRow?.n ?? 1) - 1 : (orderRow?.n ?? -1) + 1,
        latestBuildId: null,
        lastRunAt: null,
        hasChanges: false,
        hasPlan: false,
        sourceTodo: null,
        v: 1,
        createdBy: input.createdBy,
        ownerId: input.ownerId,
        turnOrigin: input.turnOrigin ?? 'woken',
        sourceBuildId: null,
        sourceKind:
          input.sourceKind ?? (input.orchestration !== undefined ? 'orchestration' : null),
        sourceRef:
          input.sourceRef ??
          (input.orchestration !== undefined
            ? orchestrationSourceRef(input.orchestration.threadId)
            : null),
        issueState: input.issueState ?? null,
        output: input.output ?? 'code',
        mode: input.mode ?? 'execute',
        ...(input.userSpecAttachmentIds !== undefined
          ? { userSpecAttachmentIds: input.userSpecAttachmentIds }
          : {}),
        ...(input.request !== undefined ? { request: input.request } : {}),
        ...(input.routeOverride !== undefined ? { routeOverride: input.routeOverride } : {}),
      })
      .run();
    for (const labelId of githubLabelIds) {
      tx.insert(todoGithubLabel).values({ todoId: id, labelId }).run();
    }
  });
  const record = getTodo(deps, id);
  if (!record) throw new Error('todo missing after insert');
  if (input.publish !== false) hub.publishTodoDoc(input.teamId, record);
  return record;
}

export function updateTodo(
  deps: TodoDeps,
  id: string,
  patch: Parameters<typeof updateAutonomousTodo>[2],
  opts: Parameters<typeof updateAutonomousTodo>[3] = {},
): TodoRecord | null {
  return updateAutonomousTodo(
    { ...deps, githubWriteTokenForRepo: (teamId) => userTokenOrNull(deps, teamId) },
    id,
    patch,
    { ...opts, textWriter: { ownerEdit: deps.user.id } },
  );
}

export type TodoTextWriter = 'request-service' | 'coordinator-title' | { ownerEdit: string };

export function updateAutonomousTodo(
  deps: TodoDeps,
  id: string,
  patch: {
    title?: string;
    spec?: string;
    phase?: Phase;
    githubLabelIds?: string[];
    orderIndex?: number;
    projectId?: string;
    routeOverride?: RouteOverride | null;
  },
  opts: {
    manualPhase?: boolean;
    userSpecAttachmentIds?: string[];
    textWriter?: TodoTextWriter;
  } = {},
): TodoRecord | null {
  const { db, hub } = deps;
  const row = getRow(deps, id);
  if (!row) return null;
  if (
    row.request !== null &&
    (patch.title !== undefined || patch.spec !== undefined) &&
    opts.textWriter === undefined
  ) {
    throw new HttpError(
      409,
      `todo ${id} carries the owner's cited words; edit it in the board, or send owner messages through the Coordinator`,
    );
  }
  if (
    opts.textWriter === 'coordinator-title' &&
    (patch.title === undefined || row.request === null)
  ) {
    throw new HttpError(
      409,
      `todo ${id} has no cited request; summary titles are only for Coordinator-created request tasks`,
    );
  }

  const sets: Partial<TodoRow> = {};
  const githubLabelIds =
    patch.githubLabelIds === undefined ? undefined : [...new Set(patch.githubLabelIds)];
  const move =
    patch.projectId !== undefined && patch.projectId !== row.projectId
      ? planProjectMove(deps, row, patch.projectId)
      : null;
  if (githubLabelIds !== undefined) {
    const targetProjectId = move?.sets.projectId ?? row.projectId;
    if (targetProjectId !== null) assertGithubLabelsInProject(db, targetProjectId, githubLabelIds);
    else if (githubLabelIds.length > 0) throw new HttpError(400, 'github labels require a project');
  }
  if (move !== null) Object.assign(sets, move.sets);
  if (githubLabelIds !== undefined || move !== null) {
    const nextLabels = githubLabelIds ?? (move !== null ? [] : todoGithubLabelIds(db, id));
    sets.correctionRequired = correctionFromGithubLabels(db, nextLabels);
  }
  if (patch.title !== undefined) sets.title = patch.title;
  if (patch.spec !== undefined) {
    sets.spec = patch.spec;
    sets.userSpecAttachmentIds = opts.userSpecAttachmentIds ?? [];
    const editor = opts.textWriter;
    if (row.request !== null && editor !== undefined && typeof editor === 'object') {
      sets.request = {
        ...(sets.request ?? row.request),
        segments: [
          {
            source: { kind: 'edit', userId: editor.ownerEdit, at: nowMs(), span: 'whole' },
            author: 'owner',
            sourceRef: null,
            text: patch.spec,
          },
        ],
      };
      sets.spec = renderTaskText(sets.request);
    }
  }
  if (patch.title !== undefined && row.request !== null) {
    sets.request = {
      ...(sets.request ?? row.request),
      titleSource: opts.textWriter === 'coordinator-title' ? 'coordinator' : 'owner',
      titleSourceRef: null,
    };
  }
  if (patch.orderIndex !== undefined) sets.orderIndex = patch.orderIndex;
  if (patch.routeOverride !== undefined) {
    const machineId = patch.routeOverride?.machineId;
    if (machineId !== undefined) {
      assertUsableTeamMachine(db, row.teamId, machineId);
    }
    const keptModel = row.routeOverride?.model;
    sets.routeOverride =
      keptModel === undefined
        ? patch.routeOverride
        : { ...(patch.routeOverride ?? {}), model: keptModel };
  }
  let manualPhaseApplied = false;
  if (patch.phase !== undefined && patch.phase !== row.phase) {
    sets.supersededBy = null;
    manualPhaseApplied = opts.manualPhase === true && canManualMovePhase(row.phase, patch.phase);
    if (!manualPhaseApplied) assertPhaseTransition(row.phase, patch.phase);
    if (patch.phase === 'done') assertCorrectionDone(db, row);
    sets.phase = patch.phase;
    sets.phaseAt = nowMs();
    Object.assign(sets, archiveWithPhase(row, patch.phase, sets.phaseAt));
  }
  db.transaction((tx) => {
    if (Object.keys(sets).length > 0) {
      sets.v = row.v + 1;
      tx.update(todo).set(sets).where(eq(todo.id, id)).run();
    }
    if (sets.phase !== undefined && sets.phaseAt !== undefined) {
      recordTransition(
        db,
        id,
        row.phase,
        sets.phase,
        manualPhaseApplied ? 'manual' : null,
        sets.phaseAt,
      );
      if (sets.phase === 'closed') {
        removeChiefWatchesForTodos(tx, row.teamId, [id]);
        dropHeldUpdatesForTodos(db, [id]);
        if (row.latestBuildId !== null) {
          clearPendingScopeWait(db, row.latestBuildId);
          releaseWorkerScopeLease(db, row.latestBuildId, sets.phaseAt);
        }
      } else if (sets.phase === 'stopped') {
        removeChiefWatchesForTodos(tx, row.teamId, [id]);
        if (row.latestBuildId !== null) {
          clearPendingScopeWait(db, row.latestBuildId);
          releaseWorkerScopeLease(db, row.latestBuildId, sets.phaseAt);
        }
      }
    }
    if (move !== null) {
      tx.update(schedule)
        .set({ projectId: move.sets.projectId })
        .where(eq(schedule.todoId, id))
        .run();
      if (githubLabelIds === undefined)
        tx.delete(todoGithubLabel).where(eq(todoGithubLabel.todoId, id)).run();
    }
    if (githubLabelIds !== undefined) {
      tx.delete(todoGithubLabel).where(eq(todoGithubLabel.todoId, id)).run();
      for (const labelId of githubLabelIds) {
        tx.insert(todoGithubLabel).values({ todoId: id, labelId }).run();
      }
    }
    if (sets.phase === 'done' && row.phase === 'needs_input' && row.latestBuildId !== null) {
      insertGateAnnouncement(deps, row.latestBuildId, DONE_ANNOUNCEMENT, deps.user.displayName);
    }
  });

  const record = getTodo(deps, id);
  if (!record) return null;
  hub.publishTodoDoc(record.teamId, record);
  if (patch.phase !== undefined && !manualPhaseApplied) {
    notifyPhaseEntry(deps, record, row.phase, patch.phase);
  }
  if (sets.phase === 'done') settleSplitOnDone(deps, id);
  if (sets.phase === 'closed') {
    pauseTodoSchedule(deps, id, ARCHIVED_SCHEDULE_PAUSE_REASON);
    if (row.latestBuildId !== null) {
      cancelQuotaWaitControl(deps.db, row.latestBuildId, sets.phaseAt ?? nowMs());
    }
  }
  return record;
}

interface ProjectMove {
  sets: Pick<TodoRow, 'projectId' | 'orderIndex'>;
}

function planProjectMove(deps: TodoDeps, row: TodoRow, projectId: string): ProjectMove {
  const target = projectOfTodo(deps.db, { projectId, teamId: row.teamId });
  if (target === undefined || isPersonalSpace(target)) {
    throw new HttpError(404, `project ${projectId}`);
  }
  if (!canMoveTodoProject(row)) {
    throw new HttpError(
      409,
      row.sourceKind === 'github-issue'
        ? t('http.todo.github_issue_move')
        : t('http.todo.started_move'),
    );
  }
  const orderRow = deps.db
    .select({ n: max(todo.orderIndex) })
    .from(todo)
    .where(and(eq(todo.projectId, target.id), eq(todo.phase, 'todo'), isNull(todo.archivedAt)))
    .get();
  return {
    sets: { projectId: target.id, orderIndex: (orderRow?.n ?? -1) + 1 },
  };
}

function recordTransition(
  db: Db,
  todoId: string,
  fromPhase: Phase,
  toPhase: Phase,
  cause: 'stop' | 'manual' | null,
  at: number,
): void {
  db.insert(todoTransition)
    .values({ id: newRecordId(), todoId, fromPhase, toPhase, cause, at })
    .run();
}

export function setTodoPhase(
  deps: TodoDeps,
  id: string,
  to: Phase,
  extra: Partial<
    Pick<TodoRow, 'hasChanges' | 'hasPlan' | 'latestBuildId' | 'lastRunAt' | 'routeOverride'>
  > = {},
  options: {
    landedMerge?: true;
    silentSettleThreadId?: string;
    silentNotification?: boolean;
    adoptedWakeStepId?: string;
    skipOwnerNotify?: boolean;
    cause?: 'stop';
  } = {},
): TodoRecord | null {
  const { db } = deps;
  const row = getRow(deps, id);
  if (!row) return null;
  if (row.phase === to) {
    const changed = (Object.keys(extra) as (keyof typeof extra)[]).filter(
      (k) => extra[k] !== undefined && JSON.stringify(extra[k]) !== JSON.stringify(row[k]),
    );
    if (changed.length > 0) {
      db.update(todo)
        .set({ ...extra, v: row.v + 1 })
        .where(eq(todo.id, id))
        .run();
    }
    reconcileOwners(deps, [id]);
    const record = getTodo(deps, id);
    if (record && changed.length > 0) deps.hub.publishTodoDoc(record.teamId, record);
    return record;
  }
  assertPhaseTransition(row.phase, to, options.cause);
  if (to === 'done' && !options.landedMerge && options.cause !== 'stop')
    assertCorrectionDone(db, row);
  return withCommitEffects(deps, (txDeps) => {
    const at = nowMs();
    if (TERMINAL_QUOTA_PHASES.has(to)) {
      cancelQuotaWaitControlsForTodo(txDeps.db, id, [row.latestBuildId, extra.latestBuildId], at);
    }
    if (abandonsQuestions(to) && row.latestBuildId !== null) {
      closeTaskCardsForSession(txDeps, row.latestBuildId, OAR_TASK_ENDED_REASON, {
        includeParked: true,
        cancelKind: 'task_ended',
      });
      closeMergeCardsForSession(txDeps, row.latestBuildId, OAR_TASK_ENDED_REASON, 'task_ended');
    }
    transitionTodoPhase(txDeps.db, {
      todoId: id,
      from: row.phase,
      to,
      ...(options.cause !== undefined ? { cause: options.cause } : {}),
      expectedVersion: row.v,
      phaseAt: at,
      extra: { ...extra, ...archiveWithPhase(row, to, at) },
    });
    recordTransition(txDeps.db, id, row.phase, to, options.cause ?? null, at);
    if (to === 'closed') {
      pauseTodoSchedule(txDeps, id, ARCHIVED_SCHEDULE_PAUSE_REASON);
      removeChiefWatchesForTodos(txDeps.db, row.teamId, [id]);
      dropHeldUpdatesForTodos(deps.db, [id]);
      if (row.latestBuildId !== null) {
        clearPendingScopeWait(txDeps.db, row.latestBuildId);
        releaseWorkerScopeLease(txDeps.db, row.latestBuildId, at);
      }
    } else if (to === 'stopped') {
      removeChiefWatchesForTodos(txDeps.db, row.teamId, [id]);
      if (row.latestBuildId !== null) {
        clearPendingScopeWait(txDeps.db, row.latestBuildId);
        releaseWorkerScopeLease(txDeps.db, row.latestBuildId, at);
      }
    }
    const record = getTodo(txDeps, id);
    if (!record) return null;
    txDeps.hub.publishTodoDoc(record.teamId, record);
    if (options.cause === 'stop') reconcileOwners(txDeps, [record.id]);
    else
      notifyPhaseEntry(txDeps, record, row.phase, to, {
        ...(options.silentSettleThreadId !== undefined
          ? { silentSettleThreadId: options.silentSettleThreadId }
          : {}),
        ...(options.silentNotification !== undefined
          ? { silentNotification: options.silentNotification }
          : {}),
        ...(options.adoptedWakeStepId !== undefined
          ? { adoptedWakeStepId: options.adoptedWakeStepId }
          : {}),
        ...(options.skipOwnerNotify === true ? { skipOwnerNotify: true } : {}),
      });
    if (to === 'done') settleSplitOnDone(txDeps, id);
    return record;
  });
}

export function settleSplitOnDone(deps: TodoDeps, childId: string): void {
  const { db } = deps;
  const child = getRow(deps, childId);
  if (child === undefined || child.sourceTodo === null) return;
  const parent = getRow(deps, child.sourceTodo);
  if (
    parent === undefined ||
    parent.archivedAt !== null ||
    parent.phase === 'done' ||
    !canTransitionPhase(parent.phase, 'done')
  )
    return;
  const children = childrenOfTodo(db, parent.id);
  if (children.length === 0) return;
  if (!children.every((c) => c.phase === 'done')) return;
  db.transaction(() => {
    setTodoPhase(deps, parent.id, 'done', { lastRunAt: nowMs() });
    if (parent.latestBuildId !== null) {
      insertGateAnnouncement(deps, parent.latestBuildId, DONE_ANNOUNCEMENT, 'Coordinator');
    }
  });
}

export function deleteTodo(deps: TodoDeps, id: string): boolean {
  const { db } = deps;
  const existing = getRow(deps, id);
  if (!existing) return false;
  db.transaction(() => {
    const buildIds = db
      .select({ id: build.id })
      .from(build)
      .where(eq(build.todoId, id))
      .all()
      .map((r) => r.id);
    if (buildIds.length > 0) {
      db.delete(message).where(inArray(message.conversationId, buildIds)).run();
      db.delete(memoryCorrection).where(inArray(memoryCorrection.buildId, buildIds)).run();
    }
    db.delete(schedule).where(eq(schedule.todoId, id)).run();
    retireTodoDeliverables(db, [id]);
    retireTodoPushState(db, existing.teamId, [id]);
    retireEntityNotifications(db, existing.teamId, [id]);
    deleteTodosByIds(db, [id]);
    if (existing.latestBuildId !== null) {
      clearPendingScopeWait(db, existing.latestBuildId);
      releaseWorkerScopeLease(db, existing.latestBuildId);
    }
    removeChiefWatchesForTodos(db, existing.teamId, [id]);
  });
  dropHeldUpdatesForTodos(db, [id]);
  deps.hub.publish(existing.teamId, () => ({ type: SSE_EVENT_TYPES.todoDeleted, todoId: id }));
  return true;
}

export function fallbackUnresolvedWakeTodosToConfirm(input: {
  readonly db: Db;
  readonly prompt: string;
  readonly outcomeKind: 'reply' | 'no_action' | 'ask' | 'none' | null;
  readonly resultStatus: string;
  readonly now?: number;
}): string[] {
  const failClosed =
    input.resultStatus !== 'completed' ||
    input.outcomeKind === 'no_action' ||
    input.outcomeKind === 'none' ||
    input.outcomeKind === null;
  if (!failClosed) return [];
  const todoIds = wakeTodoIdsFromPrompt(input.prompt);
  if (todoIds.length === 0) return [];
  const at = input.now ?? Date.now();
  const moved: string[] = [];
  for (const todoId of todoIds) {
    const row = input.db.select().from(todo).where(eq(todo.id, todoId)).get();
    if (!row) continue;
    if (row.archivedAt !== null || row.supersededBy !== null) continue;
    if (row.phase !== 'building' && row.phase !== 'queued') continue;
    if (row.hasChanges) continue;
    if (row.latestBuildId !== null && hasPendingTaskCard(input.db, row.latestBuildId)) continue;
    writeTodoPhase(input.db, {
      target: { todoId: row.id },
      phase: 'needs_input',
      phaseAt: at,
      expectedVersion: row.v,
      nextVersion: row.v + 1,
    });
    moved.push(row.id);
  }
  return moved;
}

export function isCorrectionTask(db: Db, todoId: string): boolean {
  return (
    db.select({ required: todo.correctionRequired }).from(todo).where(eq(todo.id, todoId)).get()
      ?.required === true
  );
}

const CORRECTION_GUARD_MISSING =
  'Correction tasks cannot be marked done until a correction guard pass is recorded.';

function assertCorrectionDone(db: Db, row: Pick<typeof todo.$inferSelect, 'id'>): void {
  if (isCorrectionTask(db, row.id)) throw new HttpError(409, CORRECTION_GUARD_MISSING);
}
