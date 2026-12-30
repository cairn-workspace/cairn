import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS,
  parseTriggerYamlFile,
  type ScheduleTriggerSpec,
} from '@cairn/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread, project, schedule } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { TeamStreamHub } from '../../system/events.js';
import { resolveProjectRepoCwd } from './automation-pipeline.js';
import { ownerTimeZone } from './schedule-cadence.js';
import { clearScheduleDueEvent, notifyScheduleClock } from './schedules.js';

export interface TriggersAsCodeDeps {
  db: Db;
  hub: TeamStreamHub;
  reposDir?: string | undefined;
  workspacesDir?: string | undefined;
}

export interface TriggerSyncError {
  file: string;
  message: string;
}

export interface TriggerSyncResult {
  projectId: string;
  synced: number;
  created: number;
  updated: number;
  disabled: number;
  errors: TriggerSyncError[];
}

function isYamlFile(name: string): boolean {
  return name.endsWith('.yml') || name.endsWith('.yaml');
}

function resolveSafeRepoFile(repoRoot: string, targetPath: string): string | null {
  try {
    const rootReal = realpathSync(repoRoot);
    const fileReal = realpathSync(targetPath);
    if (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}/`)) {
      return null;
    }
    return fileReal;
  } catch {
    return null;
  }
}

export function syncProjectTriggersFromRepo(
  deps: TriggersAsCodeDeps,
  input: {
    teamId: string;
    projectId: string;
    createdBy: string;
    repoDir?: string | undefined;
  },
): TriggerSyncResult {
  const projectRow = deps.db
    .select()
    .from(project)
    .where(and(eq(project.id, input.projectId), eq(project.teamId, input.teamId)))
    .get();
  if (projectRow === undefined || projectRow.archivedAt !== null) {
    throw new HttpError(404, `project ${input.projectId} not found`);
  }

  const repoDir =
    input.repoDir ?? resolveProjectRepoCwd(projectRow, deps.reposDir, deps.workspacesDir);
  if (repoDir === null || !existsSync(repoDir)) {
    return {
      projectId: projectRow.id,
      synced: 0,
      created: 0,
      updated: 0,
      disabled: 0,
      errors: [],
    };
  }

  const targetThread = deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.teamId, input.teamId),
        eq(chiefThread.projectId, projectRow.id),
        isNull(chiefThread.archivedAt),
      ),
    )
    .orderBy(desc(chiefThread.updatedAt), desc(chiefThread.id))
    .limit(1)
    .get();

  const existingCodeRows = deps.db
    .select()
    .from(schedule)
    .where(
      and(
        eq(schedule.teamId, input.teamId),
        eq(schedule.projectId, projectRow.id),
        eq(schedule.kind, 'event'),
      ),
    )
    .all()
    .filter((row) => row.triggerSpec?.codeKey?.startsWith('code:.cairn/triggers/') === true);

  const byCodeKey = new Map(existingCodeRows.map((row) => [row.triggerSpec?.codeKey ?? '', row]));

  const triggersDir = resolve(repoDir, '.cairn', 'triggers');
  const fileNames = existsSync(triggersDir)
    ? readdirSync(triggersDir).filter(isYamlFile).sort()
    : [];

  const seenKeys = new Set<string>();
  const errors: TriggerSyncError[] = [];
  let created = 0;
  let updated = 0;
  const now = nowMs();
  const tz = ownerTimeZone(deps.db, input.teamId);

  for (const fileName of fileNames) {
    const safePath = resolveSafeRepoFile(repoDir, join(triggersDir, fileName));
    if (safePath === null) {
      errors.push({ file: fileName, message: 'trigger file resolves outside repository' });
      continue;
    }
    const raw = readFileSync(safePath, 'utf8');
    const parsed = parseTriggerYamlFile(raw, fileName);
    if (!parsed.ok) {
      errors.push({ file: fileName, message: parsed.error });
      continue;
    }
    const def = parsed.trigger;
    seenKeys.add(def.codeKey);
    const triggerSpec: ScheduleTriggerSpec = {
      source: def.source,
      ...(def.topic !== undefined ? { topic: def.topic } : {}),
      ...(def.rules !== undefined ? { rules: def.rules } : {}),
      ...(def.filter !== undefined ? { filter: def.filter } : {}),
      codeKey: def.codeKey,
    };
    const existing = byCodeKey.get(def.codeKey);
    if (existing !== undefined) {
      deps.db
        .update(schedule)
        .set({
          prompt: def.prompt,
          enabled: def.enabled,
          triggerSpec,
          precheckCommand: def.precheck?.command ?? null,
          precheckTimeoutMs: def.precheck?.timeoutMs ?? AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS,
          pausedReason: def.enabled ? null : existing.pausedReason,
        })
        .where(eq(schedule.id, existing.id))
        .run();
      updated += 1;
      continue;
    }
    if (targetThread === undefined) {
      errors.push({
        file: fileName,
        message: 'project has no active Coordinator thread to attach trigger',
      });
      continue;
    }
    deps.db
      .insert(schedule)
      .values({
        id: newRecordId(),
        teamId: input.teamId,
        projectId: projectRow.id,
        todoId: null,
        chiefThreadId: targetThread.id,
        kind: 'event',
        cron: null,
        prompt: def.prompt,
        enabled: def.enabled,
        at: null,
        tz,
        triggerSpec,
        webhookTokenHash: null,
        webhookMasked: null,
        webhookDeliveries: null,
        webhookLastUsedAt: null,
        missedRunWindowMs: null,
        createdAt: now,
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: null,
        lastRunError: null,
        lastRunStepId: null,
        retryNotBefore: null,
        pausedReason: null,
        precheckCommand: def.precheck?.command ?? null,
        precheckTimeoutMs: def.precheck?.timeoutMs ?? AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS,
        skipIfRunning: false,
        consecutiveFailures: 0,
        retryCount: 0,
        lastTriggerKey: null,
        lastPrecheckAt: null,
        lastPrecheckExitCode: null,
        lastPrecheckError: null,
        createdBy: input.createdBy,
      })
      .run();
    created += 1;
  }

  let disabled = 0;
  for (const row of existingCodeRows) {
    const codeKey = row.triggerSpec?.codeKey ?? '';
    if (seenKeys.has(codeKey) || !row.enabled) continue;
    deps.db
      .update(schedule)
      .set({
        enabled: false,
        nextRunAt: null,
        retryNotBefore: null,
        pausedReason: 'removed from .cairn/triggers',
      })
      .where(eq(schedule.id, row.id))
      .run();
    clearScheduleDueEvent(deps.db, row.id);
    disabled += 1;
  }

  if (created > 0 || updated > 0 || disabled > 0) {
    notifyScheduleClock(deps.db);
  }

  return {
    projectId: projectRow.id,
    synced: created + updated,
    created,
    updated,
    disabled,
    errors,
  };
}
