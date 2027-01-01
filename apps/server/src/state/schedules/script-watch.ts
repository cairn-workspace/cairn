import {
  isChiefSideThreadId,
  isSafeAutomationRegex,
  type MachineScriptWatchEventBody,
  type MachineScriptWatchStartEvent,
  type MachineScriptWatchStopEvent,
  redactSecrets,
  SCRIPT_PROBE_DEFAULT_INTERVAL_SECONDS,
  SCRIPT_PROBE_DEFAULT_MAX_CONSECUTIVE_ERRORS,
  SCRIPT_PROBE_DEFAULT_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE,
  SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS,
  SCRIPT_PROBE_MAX_INTERVAL_SECONDS,
  SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MAX_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MIN_INTERVAL_SECONDS,
  SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MIN_TIMEOUT_SECONDS,
  type ScheduleRecord,
  type ScriptProbeSpec,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { automationRun, chiefThread, machine, project, schedule, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import { formatCrossBoundaryIngress } from '../../runtime/security/ingress-trust.js';
import { projectOfTodo } from '../../state/projects/git.js';
import { automationTriggerKey } from './automation-pipeline.js';
import {
  clearScheduleDueEvent,
  createSchedule,
  notifyScheduleClock,
  ownerTimeZone,
  type ScheduleDeps,
} from './schedules.js';

export type ScriptWatchHub = Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'>;

export interface CreateScriptWatchInput {
  readonly teamId: string;
  readonly createdBy: string;
  readonly machineId: string;
  readonly command: string;
  readonly cwd?: string | undefined;
  readonly note?: string | undefined;
  readonly intervalSeconds?: number | undefined;
  readonly probeTimeoutSeconds?: number | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly expectStdoutRegex?: string | undefined;
  readonly maxConsecutiveErrors?: number | undefined;
  readonly todoId?: string | undefined;
  readonly chiefThreadId?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly tz?: string | undefined;
}

export interface StoredScriptProbePayload {
  kind: 'script_probe';
  deliveryId: string;
  outcome: MachineScriptWatchEventBody['outcome'];
  probeCount: number;
  elapsedMs: number;
  exitCode: number | null;
  summary: string | null;
  reason: string | null;
}

const DEFAULT_SCRIPT_WATCH_NOTE =
  'Script probe condition matched. Inspect the concise status summary and continue.';

function assertIntRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${name} must be an integer between ${min} and ${max}`);
  }
}

export function normalizeScriptProbeSpec(input: {
  readonly command: string;
  readonly cwd?: string | undefined;
  readonly intervalSeconds?: number | undefined;
  readonly probeTimeoutSeconds?: number | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly expectStdoutRegex?: string | undefined;
  readonly maxConsecutiveErrors?: number | undefined;
}): ScriptProbeSpec {
  const command = input.command.trim();
  if (command === '' || command.length > 4_000) {
    throw new HttpError(400, 'command must be a non-empty string up to 4000 characters');
  }
  const intervalSeconds = input.intervalSeconds ?? SCRIPT_PROBE_DEFAULT_INTERVAL_SECONDS;
  assertIntRange(
    'intervalSeconds',
    intervalSeconds,
    SCRIPT_PROBE_MIN_INTERVAL_SECONDS,
    SCRIPT_PROBE_MAX_INTERVAL_SECONDS,
  );
  const probeTimeoutSeconds =
    input.probeTimeoutSeconds ?? SCRIPT_PROBE_DEFAULT_PROBE_TIMEOUT_SECONDS;
  assertIntRange(
    'probeTimeoutSeconds',
    probeTimeoutSeconds,
    SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS,
    SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS,
  );
  const timeoutSeconds = input.timeoutSeconds ?? SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS;
  assertIntRange(
    'timeoutSeconds',
    timeoutSeconds,
    SCRIPT_PROBE_MIN_TIMEOUT_SECONDS,
    SCRIPT_PROBE_MAX_TIMEOUT_SECONDS,
  );
  const maxConsecutiveErrors =
    input.maxConsecutiveErrors ?? SCRIPT_PROBE_DEFAULT_MAX_CONSECUTIVE_ERRORS;
  assertIntRange(
    'maxConsecutiveErrors',
    maxConsecutiveErrors,
    1,
    SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS,
  );
  const cwd = input.cwd?.trim();
  const expectStdoutRegex = input.expectStdoutRegex;
  if (expectStdoutRegex !== undefined) {
    if (
      expectStdoutRegex.length === 0 ||
      expectStdoutRegex.length > 200 ||
      !isSafeAutomationRegex(expectStdoutRegex)
    ) {
      throw new HttpError(400, 'unsafe or invalid expectStdoutRegex');
    }
  }
  return {
    command,
    ...(cwd ? { cwd } : {}),
    intervalSeconds,
    probeTimeoutSeconds,
    timeoutSeconds,
    ...(expectStdoutRegex !== undefined ? { expectStdoutRegex } : {}),
    maxConsecutiveErrors,
  };
}

function isRowTargetActive(db: Db, row: typeof schedule.$inferSelect): boolean {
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

export function buildScriptWatchStartEvent(
  row: Pick<typeof schedule.$inferSelect, 'id' | 'triggerSpec' | 'nextRunAt' | 'createdAt'>,
  now = nowMs(),
): MachineScriptWatchStartEvent | null {
  const spec = row.triggerSpec?.scriptProbe;
  if (spec === undefined) return null;
  const fallbackDeadline = (row.createdAt ?? now) + spec.timeoutSeconds * 1_000;
  const deadlineAt = row.nextRunAt ?? fallbackDeadline;
  return {
    type: 'machine.watch.script.start',
    watchId: row.id,
    command: spec.command,
    ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
    intervalMs: spec.intervalSeconds * 1_000,
    probeTimeoutMs: spec.probeTimeoutSeconds * 1_000,
    deadlineAt,
    ...(spec.expectStdoutRegex !== undefined ? { expectStdoutRegex: spec.expectStdoutRegex } : {}),
    maxConsecutiveErrors: spec.maxConsecutiveErrors,
  };
}

export function pushScriptWatchStart(
  machineHub: ScriptWatchHub | undefined,
  row: Pick<
    typeof schedule.$inferSelect,
    'id' | 'machineId' | 'triggerSpec' | 'nextRunAt' | 'createdAt'
  >,
  now = nowMs(),
): boolean {
  if (machineHub === undefined || row.machineId === null) return false;
  const event = buildScriptWatchStartEvent(row, now);
  if (event === null) return false;
  return machineHub.sendToMachine(row.machineId, event);
}

export function stopScriptWatchOnMachine(
  machineHub: ScriptWatchHub | undefined,
  row: Pick<typeof schedule.$inferSelect, 'id' | 'machineId' | 'triggerSpec'>,
): boolean {
  if (machineHub === undefined || row.machineId === null) return false;
  if (row.triggerSpec?.scriptProbe === undefined) return false;
  const stopEvent: MachineScriptWatchStopEvent = {
    type: 'machine.watch.script.stop',
    watchId: row.id,
  };
  return machineHub.sendToMachine(row.machineId, stopEvent);
}

export function createScriptWatch(
  deps: ScheduleDeps & { machineHub: ScriptWatchHub },
  input: CreateScriptWatchInput,
): ScheduleRecord {
  const spec = normalizeScriptProbeSpec(input);
  const machineRow = deps.db
    .select({ id: machine.id, teamId: machine.teamId, retiredAt: machine.retiredAt })
    .from(machine)
    .where(eq(machine.id, input.machineId))
    .get();
  if (!machineRow || machineRow.teamId !== input.teamId || machineRow.retiredAt !== null) {
    throw new HttpError(404, `machine ${input.machineId} not found`);
  }
  if (!deps.machineHub.isConnected(input.machineId)) {
    throw new HttpError(409, 'Runner is offline.');
  }

  const existingTodoSchedule =
    input.todoId !== undefined
      ? deps.db.select().from(schedule).where(eq(schedule.todoId, input.todoId)).get()
      : undefined;

  const activeCount = deps.db
    .select({
      id: schedule.id,
      triggerSpec: schedule.triggerSpec,
    })
    .from(schedule)
    .where(
      and(
        eq(schedule.machineId, input.machineId),
        eq(schedule.kind, 'event'),
        eq(schedule.enabled, true),
      ),
    )
    .all()
    .filter(
      (row) =>
        row.triggerSpec?.scriptProbe !== undefined &&
        (existingTodoSchedule === undefined || row.id !== existingTodoSchedule.id),
    ).length;
  if (activeCount >= SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE) {
    throw new HttpError(
      429,
      `runner already holds ${SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE} active script watches`,
    );
  }

  if (existingTodoSchedule !== undefined) {
    stopScriptWatchOnMachine(deps.machineHub, existingTodoSchedule);
  }

  const prompt = input.note?.trim() || DEFAULT_SCRIPT_WATCH_NOTE;
  const tz = input.tz ?? ownerTimeZone(deps.db, input.teamId);
  const record = createSchedule(deps, {
    teamId: input.teamId,
    createdBy: input.createdBy,
    machineId: input.machineId,
    kind: 'event',
    tz,
    prompt,
    triggerSpec: {
      scriptProbe: spec,
      wait: { timeoutMs: spec.timeoutSeconds * 1_000 },
    },
    ...(input.todoId !== undefined ? { todoId: input.todoId } : {}),
    ...(input.chiefThreadId !== undefined ? { chiefThreadId: input.chiefThreadId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });

  const persisted = deps.db.select().from(schedule).where(eq(schedule.id, record.id)).get();
  if (persisted !== undefined) {
    pushScriptWatchStart(deps.machineHub, persisted);
  }
  return record;
}

export function syncActiveScriptWatchesForMachine(
  db: Db,
  machineHub: ScriptWatchHub,
  machineId: string,
  now = nowMs(),
): number {
  const rows = db
    .select()
    .from(schedule)
    .where(
      and(
        eq(schedule.machineId, machineId),
        eq(schedule.kind, 'event'),
        eq(schedule.enabled, true),
      ),
    )
    .all();
  let pushed = 0;
  for (const row of rows) {
    if (row.pausedReason !== null || row.triggerSpec?.scriptProbe === undefined) continue;
    if (!isRowTargetActive(db, row)) continue;
    if (row.nextRunAt !== null && row.nextRunAt <= now) continue;
    if (pushScriptWatchStart(machineHub, row, now)) pushed += 1;
  }
  return pushed;
}

export function ingestScriptWatchEvent(
  deps: { db: Db; machineHub?: ScriptWatchHub },
  machineId: string,
  body: MachineScriptWatchEventBody,
  now = nowMs(),
): { result: 'fired' | 'duplicate' | 'ignored' } {
  const row = deps.db.select().from(schedule).where(eq(schedule.id, body.watchId)).get();
  if (
    row?.kind !== 'event' ||
    !row.enabled ||
    row.pausedReason !== null ||
    row.machineId !== machineId ||
    row.triggerSpec?.scriptProbe === undefined ||
    !isRowTargetActive(deps.db, row)
  ) {
    return { result: 'ignored' };
  }

  const triggerKey = automationTriggerKey({
    triggerKind: 'event',
    deliveryId: body.deliveryId,
    payload: { watchId: body.watchId, outcome: body.outcome, probeCount: body.probeCount },
  });
  const duplicateRun = deps.db
    .select({ id: automationRun.id })
    .from(automationRun)
    .where(and(eq(automationRun.scheduleId, row.id), eq(automationRun.triggerKey, triggerKey)))
    .get();
  if (duplicateRun !== undefined || row.lastTriggerKey === triggerKey) {
    return { result: 'duplicate' };
  }

  const payload: StoredScriptProbePayload = {
    kind: 'script_probe',
    deliveryId: body.deliveryId,
    outcome: body.outcome,
    probeCount: body.probeCount,
    elapsedMs: body.elapsedMs,
    exitCode: body.exitCode,
    summary:
      body.summary !== null ? (redactSecrets(body.summary).value as string).slice(0, 500) : null,
    reason:
      body.reason !== null ? (redactSecrets(body.reason).value as string).slice(0, 500) : null,
  };
  deps.db.transaction((tx) => {
    tx.update(schedule)
      .set({
        nextRunAt: now,
        retryNotBefore: null,
        lastTriggerKey: triggerKey,
        lastWebhookPayload: JSON.stringify(payload),
      })
      .where(eq(schedule.id, row.id))
      .run();
    clearScheduleDueEvent(tx, row.id);
  });
  notifyScheduleClock(deps.db);
  return { result: 'fired' };
}

export function parseScriptProbePayload(raw: string | null): StoredScriptProbePayload | null {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredScriptProbePayload>;
    if (parsed.kind !== 'script_probe' || typeof parsed.outcome !== 'string') return null;
    return {
      kind: 'script_probe',
      deliveryId: typeof parsed.deliveryId === 'string' ? parsed.deliveryId : '',
      outcome: parsed.outcome,
      probeCount: typeof parsed.probeCount === 'number' ? parsed.probeCount : 0,
      elapsedMs: typeof parsed.elapsedMs === 'number' ? parsed.elapsedMs : 0,
      exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : null,
      summary: typeof parsed.summary === 'string' ? parsed.summary : null,
      reason: typeof parsed.reason === 'string' ? parsed.reason : null,
    };
  } catch {
    return null;
  }
}

export function formatScriptProbeWakePrompt(
  basePrompt: string,
  spec: ScriptProbeSpec,
  payload: StoredScriptProbePayload | null,
  triggerKind: string,
): string {
  if (payload === null && triggerKind === 'timeout') {
    return `${basePrompt}\n\nScript watch timed out after ${spec.timeoutSeconds}s without matching.`;
  }
  if (payload === null) return basePrompt;
  const elapsedSec = Math.round(payload.elapsedMs / 1000);
  const heading =
    payload.outcome === 'matched'
      ? `Script watch matched after ${payload.probeCount} probe(s) (${elapsedSec}s, exit ${payload.exitCode ?? 0}).`
      : payload.outcome === 'timeout'
        ? `Script watch timed out after ${payload.probeCount} probe(s) (${elapsedSec}s).`
        : `Script watch stopped after repeated probe errors (${payload.probeCount} probe(s), ${elapsedSec}s): ${payload.reason ?? 'probe failed'}.`;
  if (payload.summary !== null && payload.summary.trim() !== '') {
    return formatCrossBoundaryIngress({
      kind: 'external_event',
      source: 'script_watch',
      basePrompt: `${basePrompt}\n\n${heading}`,
      payload: payload.summary,
    });
  }
  return `${basePrompt}\n\n${heading}`;
}
