import {
  type AutomationRunRecord,
  type EventDeliveryLogRecord,
  type EventDeliveryStatus,
  type EventTriggerSource,
  isChiefSideThreadId,
  type UnroutedDeliveryReason,
} from '@cairn/shared';
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  automationDeliveryLog,
  automationRun,
  chiefThread,
  project,
  schedule,
  team,
  todo,
} from '../../db/schema.js';
import { githubLoginOf } from '../../integrations/github-connection.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { projectOfTodo } from '../../state/projects/git.js';
import type { TeamStreamHub } from '../../system/events.js';
import {
  automationTriggerKey,
  evaluateAutomationFilter,
  evaluateAutomationIngress,
  toRunRecord,
} from './automation-pipeline.js';
import {
  asRecord,
  asString,
  type ExternalEventIngestInput,
  evaluateEventTriggerRules,
  normalizeExternalEvent,
  resolveDeliveryId,
} from './event-trigger-normalize.js';
import { appendPrSubscriptionBatch, evaluatePrSubscriptionEvent } from './pr-subscription.js';
import { clearScheduleDueEvent, notifyScheduleClock } from './schedules.js';

export interface EventTriggerDeps {
  db: Db;
  hub: TeamStreamHub;
}

export interface ExternalEventIngestResult {
  status: EventDeliveryStatus;
  reason: UnroutedDeliveryReason | null;
  deliveryId: string;
  projectId: string | null;
  routedScheduleIds: string[];
}

type DeliveryLogRow = typeof automationDeliveryLog.$inferSelect;

function resolveTeamId(db: Db, explicitTeamId?: string, projectId?: string | null): string | null {
  if (explicitTeamId !== undefined && explicitTeamId.trim() !== '') {
    const found = db.select({ id: team.id }).from(team).where(eq(team.id, explicitTeamId)).get();
    return found?.id ?? null;
  }
  if (projectId !== undefined && projectId !== null) {
    const found = db
      .select({ teamId: project.teamId })
      .from(project)
      .where(eq(project.id, projectId))
      .get();
    if (found !== undefined) return found.teamId;
  }
  const teams = db.select({ id: team.id }).from(team).limit(2).all();
  return teams.length === 1 ? (teams[0]?.id ?? null) : null;
}

function resolveProjectForEvent(
  db: Db,
  teamId: string,
  projectIdHint: string | null,
  repository: string | null,
): { id: string } | null {
  if (projectIdHint !== null) {
    const row = db
      .select({ id: project.id, archivedAt: project.archivedAt })
      .from(project)
      .where(and(eq(project.id, projectIdHint), eq(project.teamId, teamId)))
      .get();
    return row !== undefined && row.archivedAt === null ? { id: row.id } : null;
  }
  if (repository === null) return null;
  const targetRepo = repository.trim().toLowerCase();
  const rows = db
    .select({
      id: project.id,
      githubRepo: project.githubRepo,
      repositories: project.repositories,
    })
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .all();
  for (const row of rows) {
    if (row.githubRepo?.trim().toLowerCase() === targetRepo) return { id: row.id };
    if (Array.isArray(row.repositories)) {
      const matched = row.repositories.some(
        (repo) => repo.githubRepo?.trim().toLowerCase() === targetRepo,
      );
      if (matched) return { id: row.id };
    }
  }
  return null;
}

export function isScheduleTargetActive(db: Db, row: typeof schedule.$inferSelect): boolean {
  if (row.chiefThreadId !== null) {
    const threadRow = db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, row.chiefThreadId))
      .get();
    if (
      threadRow === undefined ||
      isChiefSideThreadId(threadRow.id) ||
      threadRow.teamId !== row.teamId ||
      threadRow.archivedAt !== null
    ) {
      return false;
    }
    if (threadRow.projectId === null) return true;
    const projectRow = db
      .select({ teamId: project.teamId, archivedAt: project.archivedAt })
      .from(project)
      .where(eq(project.id, threadRow.projectId))
      .get();
    return (
      projectRow !== undefined && projectRow.teamId === row.teamId && projectRow.archivedAt === null
    );
  }
  if (row.todoId !== null) {
    const todoRow = db.select().from(todo).where(eq(todo.id, row.todoId)).get();
    if (todoRow === undefined || todoRow.teamId !== row.teamId || todoRow.archivedAt !== null) {
      return false;
    }
    const projectRow = projectOfTodo(db, todoRow);
    return (
      projectRow !== undefined && projectRow.teamId === row.teamId && projectRow.archivedAt === null
    );
  }
  return false;
}

function recordDeliveryLog(
  db: Db,
  input: {
    teamId: string;
    projectId: string | null;
    scheduleId: string | null;
    source: EventTriggerSource;
    topic: string | null;
    deliveryId: string;
    status: EventDeliveryStatus;
    reason: UnroutedDeliveryReason | null;
    actor: string | null;
    repository: string | null;
    summary: string | null;
    createdAt: number;
  },
): void {
  db.insert(automationDeliveryLog)
    .values({
      id: newRecordId(),
      teamId: input.teamId,
      projectId: input.projectId,
      scheduleId: input.scheduleId,
      source: input.source,
      topic: input.topic,
      deliveryId: input.deliveryId,
      status: input.status,
      reason: input.reason,
      actor: input.actor,
      repository: input.repository,
      summary: input.summary,
      createdAt: input.createdAt,
    })
    .run();
}

function matchesTriggerSource(
  row: typeof schedule.$inferSelect,
  source: EventTriggerSource,
): boolean {
  const spec = row.triggerSpec;
  if (spec === null) return false;
  if (spec.source !== undefined) return spec.source === source;
  return spec.topic?.startsWith(`${source}.`) === true;
}

export function ingestExternalEventTrigger(
  deps: EventTriggerDeps,
  input: ExternalEventIngestInput,
): ExternalEventIngestResult {
  const at = input.now ?? nowMs();
  const deliveryId = resolveDeliveryId(input);
  const normalized = normalizeExternalEvent(input, deliveryId);
  const projectIdHint = asString(input.projectId) ?? normalized.projectIdHint;
  const teamId = resolveTeamId(deps.db, input.teamId, projectIdHint);

  if (teamId === null) {
    return {
      status: 'unrouted',
      reason: 'configuration_unavailable',
      deliveryId,
      projectId: null,
      routedScheduleIds: [],
    };
  }

  if (input.parseError === true) {
    recordDeliveryLog(deps.db, {
      teamId,
      projectId: projectIdHint,
      scheduleId: null,
      source: input.source,
      topic: normalized.topic,
      deliveryId,
      status: 'unrouted',
      reason: 'configuration_unavailable',
      actor: normalized.actor,
      repository: normalized.repository,
      summary: 'invalid JSON payload',
      createdAt: at,
    });
    return {
      status: 'unrouted',
      reason: 'configuration_unavailable',
      deliveryId,
      projectId: projectIdHint,
      routedScheduleIds: [],
    };
  }

  const resolvedProject = resolveProjectForEvent(
    deps.db,
    teamId,
    projectIdHint,
    normalized.repository,
  );
  const targetedRow =
    input.targetScheduleId !== undefined
      ? deps.db
          .select()
          .from(schedule)
          .where(
            and(
              eq(schedule.id, input.targetScheduleId),
              eq(schedule.teamId, teamId),
              eq(schedule.kind, 'event'),
              eq(schedule.enabled, true),
            ),
          )
          .get()
      : undefined;
  if (resolvedProject === null && targetedRow === undefined) {
    recordDeliveryLog(deps.db, {
      teamId,
      projectId: null,
      scheduleId: null,
      source: input.source,
      topic: normalized.topic,
      deliveryId,
      status: 'unrouted',
      reason: 'no_project_route',
      actor: normalized.actor,
      repository: normalized.repository,
      summary: normalized.summary,
      createdAt: at,
    });
    return {
      status: 'unrouted',
      reason: 'no_project_route',
      deliveryId,
      projectId: null,
      routedScheduleIds: [],
    };
  }
  const effectiveProjectId = resolvedProject?.id ?? targetedRow?.projectId ?? null;

  const allSourceCandidates =
    input.targetScheduleId !== undefined
      ? targetedRow !== undefined && matchesTriggerSource(targetedRow, input.source)
        ? [targetedRow]
        : []
      : resolvedProject === null
        ? []
        : deps.db
            .select()
            .from(schedule)
            .where(
              and(
                eq(schedule.teamId, teamId),
                eq(schedule.kind, 'event'),
                eq(schedule.enabled, true),
                or(eq(schedule.projectId, resolvedProject.id), isNull(schedule.projectId)),
              ),
            )
            .all()
            .filter((row) => matchesTriggerSource(row, input.source));

  if (allSourceCandidates.length === 0) {
    recordDeliveryLog(deps.db, {
      teamId,
      projectId: effectiveProjectId,
      scheduleId: null,
      source: input.source,
      topic: normalized.topic,
      deliveryId,
      status: 'unrouted',
      reason: 'no_trigger_for_source',
      actor: normalized.actor,
      repository: normalized.repository,
      summary: normalized.summary,
      createdAt: at,
    });
    return {
      status: 'unrouted',
      reason: 'no_trigger_for_source',
      deliveryId,
      projectId: effectiveProjectId,
      routedScheduleIds: [],
    };
  }

  const activeCandidates = allSourceCandidates.filter((row) =>
    isScheduleTargetActive(deps.db, row),
  );
  if (activeCandidates.length === 0) {
    recordDeliveryLog(deps.db, {
      teamId,
      projectId: effectiveProjectId,
      scheduleId: null,
      source: input.source,
      topic: normalized.topic,
      deliveryId,
      status: 'unrouted',
      reason: 'configuration_unavailable',
      actor: normalized.actor,
      repository: normalized.repository,
      summary: normalized.summary,
      createdAt: at,
    });
    return {
      status: 'unrouted',
      reason: 'configuration_unavailable',
      deliveryId,
      projectId: effectiveProjectId,
      routedScheduleIds: [],
    };
  }

  const rawPayload = asRecord(input.payload);
  const filterPayload = {
    ...rawPayload,
    source: input.source,
    topic: normalized.topic,
    actor: normalized.actor,
    repository:
      rawPayload.repository !== null && typeof rawPayload.repository === 'object'
        ? rawPayload.repository
        : normalized.repository,
    labels: normalized.labels,
    title: normalized.title,
    body: normalized.body,
    text: normalized.text,
    headers: input.headers ?? {},
  };

  const routedScheduleIds: string[] = [];
  let sawDuplicate = false;
  let sawFilterRejected = false;

  const teamGithubLogin = input.source === 'github' ? githubLoginOf(deps.db, teamId) : null;
  const fallbackAllowedLogins = teamGithubLogin !== null ? [teamGithubLogin] : [];

  for (const row of activeCandidates) {
    const prSub = row.triggerSpec?.prSubscription;
    if (prSub !== undefined) {
      if (prSub.wakeCount >= prSub.maxWakes) {
        deps.db
          .update(schedule)
          .set({ enabled: false, nextRunAt: null })
          .where(eq(schedule.id, row.id))
          .run();
        sawFilterRejected = true;
        continue;
      }
      const evalResult = evaluatePrSubscriptionEvent(
        prSub,
        normalized.topic,
        rawPayload,
        normalized,
        { at, fallbackAllowedLogins },
      );
      if (evalResult.outcome === 'ignore') {
        sawFilterRejected = true;
        continue;
      }
      if (evalResult.outcome === 'update_head') {
        deps.db
          .update(schedule)
          .set({
            triggerSpec: {
              ...row.triggerSpec,
              prSubscription: { ...prSub, headSha: evalResult.headSha },
            },
          })
          .where(eq(schedule.id, row.id))
          .run();
        sawFilterRejected = true;
        continue;
      }
      if (evalResult.outcome === 'close') {
        deps.db
          .update(schedule)
          .set({ enabled: false, nextRunAt: null, lastWebhookPayload: null })
          .where(eq(schedule.id, row.id))
          .run();
        sawFilterRejected = true;
        continue;
      }
      const priorDelivery = deps.db
        .select({ id: automationDeliveryLog.id })
        .from(automationDeliveryLog)
        .where(
          and(
            eq(automationDeliveryLog.scheduleId, row.id),
            eq(automationDeliveryLog.deliveryId, deliveryId),
            eq(automationDeliveryLog.status, 'routed'),
          ),
        )
        .get();
      if (priorDelivery !== undefined) {
        sawDuplicate = true;
        continue;
      }
      const triggerKey = automationTriggerKey({
        triggerKind: 'event',
        deliveryId,
        payload: filterPayload,
      });
      const decision = evaluateAutomationIngress(deps.db, row, {
        triggerKind: 'event',
        triggerKey,
        payload: filterPayload,
        now: at,
      });
      if (decision === 'duplicate') {
        sawDuplicate = true;
        continue;
      }
      const batchUpdate = appendPrSubscriptionBatch(
        row.lastWebhookPayload,
        evalResult.item,
        evalResult.terminal,
      );
      if (batchUpdate.duplicate) {
        sawDuplicate = true;
        continue;
      }
      const scheduledAt = evalResult.terminal ? at : at + evalResult.debounceMs;
      deps.db.transaction((tx) => {
        tx.update(schedule)
          .set({
            nextRunAt: scheduledAt,
            retryNotBefore: null,
            lastTriggerKey: triggerKey,
            lastWebhookPayload: batchUpdate.serialized,
          })
          .where(eq(schedule.id, row.id))
          .run();
        clearScheduleDueEvent(tx, row.id);
      });
      notifyScheduleClock(deps.db);
      routedScheduleIds.push(row.id);
      recordDeliveryLog(deps.db, {
        teamId,
        projectId: effectiveProjectId,
        scheduleId: row.id,
        source: input.source,
        topic: normalized.topic,
        deliveryId,
        status: 'routed',
        reason: null,
        actor: normalized.actor,
        repository: normalized.repository,
        summary: normalized.summary,
        createdAt: at,
      });
      continue;
    }
    if (row.triggerSpec?.topic !== undefined && row.triggerSpec.topic !== normalized.topic) {
      sawFilterRejected = true;
      continue;
    }
    if (!evaluateEventTriggerRules(row.triggerSpec?.rules, normalized)) {
      sawFilterRejected = true;
      continue;
    }
    if (!evaluateAutomationFilter(row.triggerSpec?.filter, filterPayload)) {
      sawFilterRejected = true;
      continue;
    }
    const triggerKey = automationTriggerKey({
      triggerKind: 'event',
      deliveryId,
      payload: filterPayload,
    });
    const decision = evaluateAutomationIngress(deps.db, row, {
      triggerKind: 'event',
      triggerKey,
      payload: filterPayload,
      now: at,
    });
    if (decision === 'duplicate') {
      sawDuplicate = true;
      continue;
    }
    if (decision === 'skipped_filter') {
      sawFilterRejected = true;
      continue;
    }
    deps.db.transaction((tx) => {
      tx.update(schedule)
        .set({ nextRunAt: at, retryNotBefore: null, lastTriggerKey: triggerKey })
        .where(eq(schedule.id, row.id))
        .run();
      clearScheduleDueEvent(tx, row.id);
    });
    notifyScheduleClock(deps.db);
    routedScheduleIds.push(row.id);
    recordDeliveryLog(deps.db, {
      teamId,
      projectId: effectiveProjectId,
      scheduleId: row.id,
      source: input.source,
      topic: normalized.topic,
      deliveryId,
      status: 'routed',
      reason: null,
      actor: normalized.actor,
      repository: normalized.repository,
      summary: normalized.summary,
      createdAt: at,
    });
  }

  if (routedScheduleIds.length > 0) {
    return {
      status: 'routed',
      reason: null,
      deliveryId,
      projectId: effectiveProjectId,
      routedScheduleIds,
    };
  }
  if (sawDuplicate) {
    recordDeliveryLog(deps.db, {
      teamId,
      projectId: effectiveProjectId,
      scheduleId: null,
      source: input.source,
      topic: normalized.topic,
      deliveryId,
      status: 'duplicate',
      reason: null,
      actor: normalized.actor,
      repository: normalized.repository,
      summary: normalized.summary,
      createdAt: at,
    });
    return {
      status: 'duplicate',
      reason: null,
      deliveryId,
      projectId: effectiveProjectId,
      routedScheduleIds: [],
    };
  }
  const finalReason: UnroutedDeliveryReason = sawFilterRejected
    ? 'trigger_filters_rejected'
    : 'no_trigger_for_source';
  recordDeliveryLog(deps.db, {
    teamId,
    projectId: effectiveProjectId,
    scheduleId: null,
    source: input.source,
    topic: normalized.topic,
    deliveryId,
    status: 'unrouted',
    reason: finalReason,
    actor: normalized.actor,
    repository: normalized.repository,
    summary: normalized.summary,
    createdAt: at,
  });
  return {
    status: 'unrouted',
    reason: finalReason,
    deliveryId,
    projectId: effectiveProjectId,
    routedScheduleIds: [],
  };
}

function toDeliveryLogRecord(row: DeliveryLogRow): EventDeliveryLogRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    scheduleId: row.scheduleId,
    source: row.source,
    topic: row.topic,
    deliveryId: row.deliveryId,
    status: row.status,
    reason: row.reason,
    actor: row.actor,
    repository: row.repository,
    summary: row.summary,
    createdAt: row.createdAt,
  };
}

export function listEventDeliveryLogs(
  db: Db,
  input: {
    teamId: string;
    projectId?: string | undefined;
    scheduleId?: string | undefined;
    status?: EventDeliveryStatus | undefined;
    source?: EventTriggerSource | undefined;
    limit?: number | undefined;
  },
): EventDeliveryLogRecord[] {
  const conditions = [eq(automationDeliveryLog.teamId, input.teamId)];
  if (input.projectId !== undefined) {
    conditions.push(eq(automationDeliveryLog.projectId, input.projectId));
  }
  if (input.scheduleId !== undefined) {
    conditions.push(eq(automationDeliveryLog.scheduleId, input.scheduleId));
  }
  if (input.status !== undefined) {
    conditions.push(eq(automationDeliveryLog.status, input.status));
  }
  if (input.source !== undefined) {
    conditions.push(eq(automationDeliveryLog.source, input.source));
  }
  return db
    .select()
    .from(automationDeliveryLog)
    .where(and(...conditions))
    .orderBy(desc(automationDeliveryLog.createdAt), desc(automationDeliveryLog.id))
    .limit(Math.min(Math.max(1, input.limit ?? 50), 200))
    .all()
    .map(toDeliveryLogRecord);
}

export function listTeamAutomationActivity(
  db: Db,
  input: {
    teamId: string;
    projectId?: string | undefined;
    scheduleId?: string | undefined;
    status?: EventDeliveryStatus | undefined;
    source?: EventTriggerSource | undefined;
    limit?: number | undefined;
  },
): { runs: AutomationRunRecord[]; deliveries: EventDeliveryLogRecord[] } {
  const cap = Math.min(Math.max(1, input.limit ?? 50), 200);
  const runRows = db
    .select()
    .from(automationRun)
    .where(
      and(
        eq(automationRun.teamId, input.teamId),
        input.scheduleId === undefined ? undefined : eq(automationRun.scheduleId, input.scheduleId),
      ),
    )
    .orderBy(desc(automationRun.createdAt), desc(automationRun.id))
    .limit(cap)
    .all();
  const runs: AutomationRunRecord[] = runRows.map(toRunRecord);
  const deliveries = listEventDeliveryLogs(db, { ...input, limit: cap });
  return { runs, deliveries };
}
