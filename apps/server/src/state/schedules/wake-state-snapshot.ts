import type { MachineOfflineReason } from '@cairn/shared';
import { and, asc, desc, eq, isNull, like, notInArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { automationRun, machine, todo } from '../../db/schema.js';
import { sha256Hex } from '../../lib/crypto.js';

export const WAKE_DIGEST_PREFIX = 'wake_digest:';
export const WAKE_DIGEST_UNCHANGED_PREFIX = 'wake_digest_unchanged:';

const UNSEEN_WAKE_STATUSES = [
  'skipped_precheck',
  'skipped_filter',
  'skipped_running',
  'duplicate',
  // A wake that failed never looked at the state it was given, so its digest
  // must not make the retry look like "nothing changed".
  'failed',
] as const;

const MAX_SNAPSHOT_TASKS = 30;
const MAX_SNAPSHOT_MACHINES = 20;

export interface CoordinatorWakeTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly phase: string;
  readonly projectId: string | null;
  readonly hasChanges: boolean;
  readonly correctionRequired: boolean;
  readonly v: number;
}

export interface CoordinatorWakeMachineSummary {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly offlineReason: MachineOfflineReason | null;
  readonly acceptsAutoDispatch: boolean;
}

export interface CoordinatorWakeSnapshot {
  readonly digest: string;
  readonly tasks: readonly CoordinatorWakeTaskSummary[];
  readonly machines: readonly CoordinatorWakeMachineSummary[];
}

export interface WakeMachineConnectivity {
  isConnected(machineId: string): boolean;
}

export function captureCoordinatorWakeSnapshot(
  db: Db,
  input: {
    readonly teamId: string;
    readonly projectId?: string | null;
    readonly machineHub?: WakeMachineConnectivity;
  },
): CoordinatorWakeSnapshot {
  const todoWhere =
    input.projectId != null
      ? and(
          eq(todo.teamId, input.teamId),
          eq(todo.projectId, input.projectId),
          isNull(todo.archivedAt),
        )
      : and(eq(todo.teamId, input.teamId), isNull(todo.archivedAt));
  const tasks: CoordinatorWakeTaskSummary[] = db
    .select({
      id: todo.id,
      title: todo.title,
      phase: todo.phase,
      projectId: todo.projectId,
      hasChanges: todo.hasChanges,
      correctionRequired: todo.correctionRequired,
      v: todo.v,
    })
    .from(todo)
    .where(todoWhere)
    .orderBy(asc(todo.id))
    .all()
    .map((row) => ({
      id: row.id,
      title: row.title,
      phase: row.phase,
      projectId: row.projectId,
      hasChanges: Boolean(row.hasChanges),
      correctionRequired: Boolean(row.correctionRequired),
      v: row.v,
    }));

  const machines: CoordinatorWakeMachineSummary[] = db
    .select({
      id: machine.id,
      name: machine.name,
      online: machine.online,
      offlineReason: machine.offlineReason,
      acceptsAutoDispatch: machine.acceptsAutoDispatch,
    })
    .from(machine)
    .where(and(eq(machine.teamId, input.teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.id))
    .all()
    .map((row) => {
      const online =
        input.machineHub !== undefined ? input.machineHub.isConnected(row.id) : Boolean(row.online);
      return {
        id: row.id,
        name: row.name,
        online,
        offlineReason: online ? null : (row.offlineReason ?? null),
        acceptsAutoDispatch: Boolean(row.acceptsAutoDispatch),
      };
    });

  const digest = sha256Hex(JSON.stringify({ tasks, machines }));
  return { digest, tasks, machines };
}

export function lastCheckedWakeDigest(db: Db, scheduleId: string): string | null {
  const row = db
    .select({ precheckOutput: automationRun.precheckOutput })
    .from(automationRun)
    .where(
      and(
        eq(automationRun.scheduleId, scheduleId),
        like(automationRun.precheckOutput, `${WAKE_DIGEST_PREFIX}%`),
        notInArray(automationRun.status, [...UNSEEN_WAKE_STATUSES]),
      ),
    )
    .orderBy(desc(automationRun.createdAt), desc(automationRun.id))
    .limit(1)
    .get();
  if (row?.precheckOutput == null || !row.precheckOutput.startsWith(WAKE_DIGEST_PREFIX)) {
    return null;
  }
  const digest = row.precheckOutput.slice(WAKE_DIGEST_PREFIX.length).split('\n')[0]?.trim() ?? '';
  return digest === '' ? null : digest;
}

export function formatCoordinatorWakeSnapshot(snapshot: CoordinatorWakeSnapshot): string {
  const phaseCounts = new Map<string, number>();
  for (const task of snapshot.tasks) {
    phaseCounts.set(task.phase, (phaseCounts.get(task.phase) ?? 0) + 1);
  }
  const countsSummary = [...phaseCounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([phase, count]) => `${phase}=${count}`)
    .join(', ');
  const taskLines = snapshot.tasks.slice(0, MAX_SNAPSHOT_TASKS).map((task) => {
    const flags = [
      task.projectId !== null ? `project=${task.projectId}` : null,
      task.hasChanges ? 'changes=yes' : null,
      task.correctionRequired ? 'correction=yes' : null,
    ].filter((item): item is string => item !== null);
    const suffix = flags.length > 0 ? ` (${flags.join(', ')})` : '';
    return `- [${task.phase}] ${task.id} ${task.title}${suffix}`;
  });
  const onlineCount = snapshot.machines.filter((m) => m.online).length;
  const machineLines = snapshot.machines.slice(0, MAX_SNAPSHOT_MACHINES).map((m) => {
    const status = m.online ? 'online' : m.offlineReason ? `offline:${m.offlineReason}` : 'offline';
    return `- [${status}] ${m.id} ${m.name}`;
  });

  return [
    `Live read-only workspace state snapshot (digest: ${snapshot.digest.slice(0, 12)}):`,
    `<live_state_snapshot digest="${snapshot.digest}">`,
    `Tasks: total=${snapshot.tasks.length}${countsSummary !== '' ? ` (${countsSummary})` : ''}`,
    ...(taskLines.length > 0 ? taskLines : ['- none']),
    `Machines: total=${snapshot.machines.length} (online=${onlineCount})`,
    ...(machineLines.length > 0 ? machineLines : ['- none']),
    '</live_state_snapshot>',
    'Automation wakes are silent by default; call reply_to_owner(text) only when there is an actionable update to surface to the owner, otherwise call no_action_needed(reason) to stay silent.',
  ].join('\n');
}

export function injectCoordinatorWakeSnapshot(
  prompt: string,
  snapshot: CoordinatorWakeSnapshot | undefined,
): string {
  if (snapshot === undefined || prompt.includes('<live_state_snapshot')) return prompt;
  return `${prompt}\n\n${formatCoordinatorWakeSnapshot(snapshot)}`;
}
