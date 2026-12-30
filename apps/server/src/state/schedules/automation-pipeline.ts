import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTOMATION_OUTPUT_CAP_BYTES,
  AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS,
  AUTOMATION_PRECHECK_MAX_TIMEOUT_MS,
  type AutomationFilter,
  type AutomationFilterClause,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationTriggerKind,
  classifyQuietNoop,
  isSafeAutomationPath,
  isSafeAutomationRegex,
  redactSecrets,
} from '@cairn/shared';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { automationRun, project, schedule } from '../../db/schema.js';
import { sha256Hex } from '../../lib/crypto.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { repoDirFor } from '../../services/projects/git.js';
import {
  type CoordinatorWakeSnapshot,
  captureCoordinatorWakeSnapshot,
  lastCheckedWakeDigest,
  WAKE_DIGEST_PREFIX,
  WAKE_DIGEST_UNCHANGED_PREFIX,
  type WakeMachineConnectivity,
} from './wake-state-snapshot.js';

export const MANUAL_TRIGGER_KEY_PREFIX = 'manual:';

export function clearManualTriggerKeySql() {
  return sql<
    string | null
  >`CASE WHEN ${schedule.lastTriggerKey} LIKE ${`${MANUAL_TRIGGER_KEY_PREFIX}%`} THEN NULL ELSE ${schedule.lastTriggerKey} END`;
}

export const AUTOMATION_HUMAN_TAKEOVER_REASON = 'human_takeover';

export type ScheduleAutomationRow = typeof schedule.$inferSelect;
export type AutomationRunRow = typeof automationRun.$inferSelect;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(',')}}`;
}

export function automationTriggerKey(input: {
  triggerKind: AutomationTriggerKind;
  deliveryId?: string | undefined;
  payload?: unknown;
}): string {
  const payloadHash = sha256Hex(stableJson(input.payload ?? null));
  const delivery = input.deliveryId?.trim() || 'no-delivery';
  return `${input.triggerKind}:${delivery}:${payloadHash}`;
}

function pathValue(input: unknown, path: string): { present: boolean; value: unknown } {
  if (!isSafeAutomationPath(path)) return { present: false, value: undefined };
  let current = input;
  for (const part of path.split('.')) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(part)) return { present: false, value: undefined };
      const index = Number(part);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) {
        return { present: false, value: undefined };
      }
      current = current[index];
      continue;
    }
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part)) {
      return { present: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[part];
  }
  return { present: true, value: current };
}

function jsonEquals(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

export function automationRegexIsSafe(pattern: string): boolean {
  return isSafeAutomationRegex(pattern);
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return null;
}

function clauseMatches(clause: AutomationFilterClause, payload: unknown): boolean {
  const read = pathValue(payload, clause.path);
  if (clause.exists !== undefined && read.present !== clause.exists) return false;
  if (!read.present) return clause.exists === false;
  if (clause.equals !== undefined && !jsonEquals(read.value, clause.equals)) return false;
  if (
    clause.oneOf !== undefined &&
    !clause.oneOf.some((candidate) => jsonEquals(read.value, candidate))
  ) {
    return false;
  }
  if (clause.regex !== undefined) {
    if (!automationRegexIsSafe(clause.regex)) return false;
    const text = scalarText(read.value);
    if (text === null || !new RegExp(clause.regex).test(text)) return false;
  }
  return true;
}

export function evaluateAutomationFilter(
  filter: AutomationFilter | null | undefined,
  payload: unknown,
): boolean {
  if (filter === null || filter === undefined) return true;
  const allOk =
    filter.all === undefined || filter.all.every((clause) => clauseMatches(clause, payload));
  const anyOk =
    filter.any === undefined || filter.any.some((clause) => clauseMatches(clause, payload));
  return allOk && anyOk;
}

export interface PrecheckResult {
  exitCode: number | null;
  output: string;
  error: string | null;
  timedOut: boolean;
  durationMs: number;
}

function capUtf8Bytes(text: string, maxBytes = AUTOMATION_OUTPUT_CAP_BYTES): string {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maxBytes) return text;
  let end = Math.min(text.length, Math.floor((text.length * maxBytes) / bytes) + 1);
  let sliced = text.slice(0, end);
  while (Buffer.byteLength(sliced, 'utf8') > maxBytes && end > 0) {
    end -= 1;
    sliced = text.slice(0, end);
  }
  return sliced;
}

function redactAndCap(text: string): string {
  const capped = capUtf8Bytes(text, AUTOMATION_OUTPUT_CAP_BYTES);
  const redacted = redactSecrets(capped).value;
  return typeof redacted === 'string' ? capUtf8Bytes(redacted, AUTOMATION_OUTPUT_CAP_BYTES) : '';
}

function killProcessGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group may already be gone; fall back to direct child kill.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore ESRCH if already exited.
  }
}

function precheckEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'TZ'] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.PATH ??= '/usr/local/bin:/usr/bin:/bin';
  return env;
}

export function runAutomationPrecheck(input: {
  command: string;
  cwd: string;
  timeoutMs?: number | undefined;
}): Promise<PrecheckResult> {
  const timeoutMs = Math.min(
    Math.max(1, input.timeoutMs ?? AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS),
    AUTOMATION_PRECHECK_MAX_TIMEOUT_MS,
  );
  const started = nowMs();
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let spawnError: string | null = null;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null, error: string | null = spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      const rawOutput = Buffer.concat(chunks, totalBytes).toString('utf8');
      const redactedError =
        error === null
          ? null
          : typeof redactSecrets(error).value === 'string'
            ? (redactSecrets(error).value as string)
            : error;
      resolve({
        exitCode,
        output: redactAndCap(rawOutput),
        error: redactedError,
        timedOut,
        durationMs: nowMs() - started,
      });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('/bin/sh', ['-c', input.command], {
        cwd: input.cwd,
        env: precheckEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (error) {
      finish(null, error instanceof Error ? error.message : String(error));
      return;
    }
    const append = (chunk: Buffer) => {
      if (totalBytes >= AUTOMATION_OUTPUT_CAP_BYTES) return;
      const remaining = AUTOMATION_OUTPUT_CAP_BYTES - totalBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      totalBytes += slice.byteLength;
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (error) => {
      spawnError = error.message;
      finish(null, error.message);
    });
    child.on('close', (code, signal) => {
      if (timedOut) {
        killProcessGroup(child, 'SIGKILL');
        finish(null, `precheck timed out after ${timeoutMs}ms`);
      } else if (signal !== null && code === null) finish(null, `precheck terminated by ${signal}`);
      else finish(code);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (settled) return;
        killProcessGroup(child, 'SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 500);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();
  });
}

export function toRunRecord(row: AutomationRunRow): AutomationRunRecord {
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    teamId: row.teamId,
    threadId: row.threadId,
    triggerKind: row.triggerKind,
    triggerKey: row.triggerKey,
    status: row.status,
    precheckExitCode: row.precheckExitCode,
    precheckOutput: row.precheckOutput,
    tokensUsed: row.tokensUsed,
    causedByAutomationId: row.causedByAutomationId,
    error: row.error,
    sessionId: row.sessionId,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

export function listAutomationRuns(db: Db, scheduleId: string, limit = 20): AutomationRunRecord[] {
  return db
    .select()
    .from(automationRun)
    .where(eq(automationRun.scheduleId, scheduleId))
    .orderBy(desc(automationRun.createdAt), desc(automationRun.id))
    .limit(Math.min(Math.max(1, limit), 100))
    .all()
    .map(toRunRecord);
}

export function latestAutomationRun(
  db: Db,
  input: { scheduleId?: string; sessionId?: string },
): AutomationRunRow | undefined {
  if (input.sessionId !== undefined) {
    return db
      .select()
      .from(automationRun)
      .where(eq(automationRun.sessionId, input.sessionId))
      .orderBy(desc(automationRun.createdAt), desc(automationRun.id))
      .limit(1)
      .get();
  }
  if (input.scheduleId === undefined) return undefined;
  return db
    .select()
    .from(automationRun)
    .where(eq(automationRun.scheduleId, input.scheduleId))
    .orderBy(desc(automationRun.createdAt), desc(automationRun.id))
    .limit(1)
    .get();
}

function insertRun(
  db: Db,
  row: ScheduleAutomationRow,
  input: {
    triggerKind: AutomationTriggerKind;
    triggerKey?: string | null;
    status: AutomationRunStatus;
    causedByAutomationId?: string | null;
    error?: string | null;
    now?: number;
    finished?: boolean;
  },
): AutomationRunRow {
  const at = input.now ?? nowMs();
  const values = {
    id: newRecordId(),
    scheduleId: row.id,
    teamId: row.teamId,
    threadId: row.chiefThreadId ?? row.todoId,
    triggerKind: input.triggerKind,
    triggerKey: input.triggerKey ?? null,
    status: input.status,
    precheckExitCode: null,
    precheckOutput: null,
    tokensUsed: 0,
    causedByAutomationId: input.causedByAutomationId ?? null,
    error: input.error ?? null,
    sessionId: null,
    createdAt: at,
    startedAt: null,
    finishedAt: input.finished === true ? at : null,
  };
  db.insert(automationRun).values(values).run();
  return (
    db.select().from(automationRun).where(eq(automationRun.id, values.id)).get() ?? {
      ...values,
    }
  );
}

export type AutomationAdmission =
  | { decision: 'wake'; run: AutomationRunRow; wakeSnapshot?: CoordinatorWakeSnapshot }
  | {
      decision: 'skip';
      status: 'duplicate' | 'skipped_filter' | 'skipped_precheck';
      run: AutomationRunRow;
      /** The precheck itself could not run (timeout, spawn error); the caller records the failure. */
      infrastructureError?: string;
    };

function finishRun(
  db: Db,
  runId: string,
  patch: Partial<typeof automationRun.$inferInsert> & { status: AutomationRunStatus },
  at = nowMs(),
): void {
  db.update(automationRun)
    .set({ ...patch, finishedAt: patch.finishedAt ?? at })
    .where(eq(automationRun.id, runId))
    .run();
}

/**
 * The repo directory a scheduled worker runs in, or null when the project has
 * no local path, hosted clone or workspace. Shared so the precheck gate runs in
 * the same directory the worker will use.
 */
export function resolveProjectRepoCwd(
  projectRow: {
    id: string;
    teamId: string;
    localPath: string | null;
    repoKind: string | null;
    repoName: string | null;
  },
  reposDir?: string,
  workspacesDir?: string,
): string | null {
  const local = projectRow.localPath?.trim();
  if (local) return local;
  if (projectRow.repoKind === 'hosted' && projectRow.repoName && reposDir) {
    return repoDirFor(reposDir, projectRow.teamId, projectRow.repoName);
  }
  if ((projectRow.repoKind === null || projectRow.repoKind === 'none') && workspacesDir) {
    const dir = join(workspacesDir, 'projects', projectRow.id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  return null;
}

async function precheckCwd(
  db: Db,
  row: ScheduleAutomationRow,
  input: { dataDir?: string; reposDir?: string; workspacesDir?: string },
): Promise<string> {
  if (row.projectId !== null) {
    const projectRow = db.select().from(project).where(eq(project.id, row.projectId)).get();
    if (projectRow) {
      const cwd = resolveProjectRepoCwd(projectRow, input.reposDir, input.workspacesDir);
      if (cwd !== null) return cwd;
    }
  }
  const root = join(input.dataDir ?? tmpdir(), 'automation-work', row.id);
  mkdirSync(root, { recursive: true });
  return root;
}

export function recordAutomationDuplicate(
  db: Db,
  row: ScheduleAutomationRow,
  input: {
    triggerKind: AutomationTriggerKind;
    causedByAutomationId?: string | null;
    error?: string;
    now?: number;
  },
): void {
  insertRun(db, row, {
    triggerKind: input.triggerKind,
    triggerKey: null,
    status: 'duplicate',
    causedByAutomationId: input.causedByAutomationId ?? null,
    error: input.error ?? 'duplicate automation trigger',
    now: input.now ?? nowMs(),
    finished: true,
  });
}

/**
 * Record a `skipIfRunning` skip. The trigger advanced its own slot without
 * waking a model because the target was still busy; keep it in run history
 * so a skip is as auditable as a precheck or filter miss.
 */
export function recordAutomationSkippedRunning(
  db: Db,
  row: ScheduleAutomationRow,
  input: { triggerKind: AutomationTriggerKind; now?: number },
): AutomationRunRow {
  return insertRun(db, row, {
    triggerKind: input.triggerKind,
    status: 'skipped_running',
    error: 'target is still running',
    now: input.now ?? nowMs(),
    finished: true,
  });
}

export type AutomationIngressDecision = 'accept' | 'duplicate' | 'skipped_filter';

/**
 * Evaluate the zero-token ingress gates that happen before a trigger is armed.
 * Accepted triggers only arm the schedule; the scheduler writes the accepted
 * run when it actually reaches the precheck/wake stage.
 */
export function evaluateAutomationIngress(
  db: Db,
  row: ScheduleAutomationRow,
  input: {
    triggerKind: AutomationTriggerKind;
    triggerKey: string;
    causedByAutomationId?: string | null;
    payload?: unknown;
    now?: number;
  },
): AutomationIngressDecision {
  const at = input.now ?? nowMs();
  if (input.causedByAutomationId === row.id) {
    insertRun(db, row, {
      ...input,
      triggerKey: null,
      status: 'duplicate',
      error: 'automation self-trigger rejected',
      now: at,
      finished: true,
    });
    return 'duplicate';
  }
  const existing = db
    .select({ id: automationRun.id })
    .from(automationRun)
    .where(
      and(eq(automationRun.scheduleId, row.id), eq(automationRun.triggerKey, input.triggerKey)),
    )
    .get();
  if (existing !== undefined || row.lastTriggerKey === input.triggerKey) {
    insertRun(db, row, {
      ...input,
      triggerKey: null,
      status: 'duplicate',
      error: 'duplicate automation trigger',
      now: at,
      finished: true,
    });
    return 'duplicate';
  }
  if (!evaluateAutomationFilter(row.triggerSpec?.filter, input.payload)) {
    insertRun(db, row, {
      ...input,
      status: 'skipped_filter',
      now: at,
      finished: true,
    });
    return 'skipped_filter';
  }
  return 'accept';
}

/**
 * Admit one automation trigger through dedupe, anti-self-trigger, structured
 * filtering and the zero-token shell precheck. Only a `wake` decision may wake
 * a model; every skip is durable audit with `tokensUsed=0`.
 */
export async function admitAutomationTrigger(
  db: Db,
  row: ScheduleAutomationRow,
  input: {
    triggerKind: AutomationTriggerKind;
    triggerKey?: string | null;
    causedByAutomationId?: string | null;
    payload?: unknown;
    now?: number;
    dataDir?: string;
    reposDir?: string;
    workspacesDir?: string;
    runPrecheck?: boolean;
    filterAlreadyEvaluated?: boolean;
    machineHub?: WakeMachineConnectivity;
  },
): Promise<AutomationAdmission> {
  const at = input.now ?? nowMs();
  if (input.causedByAutomationId !== undefined && input.causedByAutomationId === row.id) {
    return {
      decision: 'skip',
      status: 'duplicate',
      run: insertRun(db, row, {
        ...input,
        triggerKey: null,
        status: 'duplicate',
        error: 'automation self-trigger rejected',
        now: at,
        finished: true,
      }),
    };
  }
  if (input.triggerKey != null) {
    const existing = db
      .select({ id: automationRun.id })
      .from(automationRun)
      .where(
        and(eq(automationRun.scheduleId, row.id), eq(automationRun.triggerKey, input.triggerKey)),
      )
      .get();
    if (existing !== undefined) {
      return {
        decision: 'skip',
        status: 'duplicate',
        run: insertRun(db, row, {
          ...input,
          triggerKey: null,
          status: 'duplicate',
          error: 'duplicate automation trigger',
          now: at,
          finished: true,
        }),
      };
    }
  }
  if (
    input.filterAlreadyEvaluated !== true &&
    !evaluateAutomationFilter(row.triggerSpec?.filter, input.payload)
  ) {
    return {
      decision: 'skip',
      status: 'skipped_filter',
      run: insertRun(db, row, {
        ...input,
        status: 'skipped_filter',
        now: at,
        finished: true,
      }),
    };
  }
  const initialStatus: AutomationRunStatus =
    input.triggerKind === 'timeout' ? 'timed_out' : 'accepted';
  const run = insertRun(db, row, { ...input, status: initialStatus, now: at });
  const wakeSnapshot =
    row.chiefThreadId !== null
      ? captureCoordinatorWakeSnapshot(db, {
          teamId: row.teamId,
          projectId: row.projectId,
          ...(input.machineHub !== undefined ? { machineHub: input.machineHub } : {}),
        })
      : undefined;
  if (
    input.triggerKind === 'manual' ||
    input.runPrecheck === false ||
    row.precheckCommand === null ||
    row.precheckCommand.trim() === ''
  ) {
    if (
      wakeSnapshot !== undefined &&
      input.triggerKind === 'schedule' &&
      input.runPrecheck !== false
    ) {
      const prevDigest = lastCheckedWakeDigest(db, row.id);
      if (prevDigest !== null && prevDigest === wakeSnapshot.digest) {
        const unchangedOutput = `${WAKE_DIGEST_UNCHANGED_PREFIX}${wakeSnapshot.digest}`;
        db.update(schedule)
          .set({ lastPrecheckAt: at, lastPrecheckExitCode: 1, lastPrecheckError: null })
          .where(eq(schedule.id, row.id))
          .run();
        finishRun(
          db,
          run.id,
          {
            status: 'skipped_precheck',
            precheckExitCode: 1,
            precheckOutput: unchangedOutput,
            error: null,
          },
          at,
        );
        return {
          decision: 'skip',
          status: 'skipped_precheck',
          run: {
            ...run,
            status: 'skipped_precheck',
            precheckExitCode: 1,
            precheckOutput: unchangedOutput,
            error: null,
            finishedAt: at,
          },
        };
      }
    }
    if (wakeSnapshot !== undefined) {
      const digestOutput = `${WAKE_DIGEST_PREFIX}${wakeSnapshot.digest}`;
      db.update(automationRun)
        .set({ precheckOutput: digestOutput })
        .where(eq(automationRun.id, run.id))
        .run();
      return {
        decision: 'wake',
        run: { ...run, precheckOutput: digestOutput },
        wakeSnapshot,
      };
    }
    return { decision: 'wake', run };
  }
  const cwd = await precheckCwd(db, row, input);
  const result = await runAutomationPrecheck({
    command: row.precheckCommand,
    cwd,
    timeoutMs: row.precheckTimeoutMs,
  });
  db.update(schedule)
    .set({
      lastPrecheckAt: at,
      lastPrecheckExitCode: result.exitCode,
      lastPrecheckError: result.error,
    })
    .where(eq(schedule.id, row.id))
    .run();
  if (result.exitCode === 0) {
    db.update(automationRun)
      .set({ precheckExitCode: result.exitCode, precheckOutput: result.output })
      .where(eq(automationRun.id, run.id))
      .run();
    return {
      decision: 'wake',
      run: { ...run, precheckExitCode: 0, precheckOutput: result.output },
      ...(wakeSnapshot !== undefined ? { wakeSnapshot } : {}),
    };
  }
  const infrastructureFailure =
    result.timedOut || result.error !== null || result.exitCode === null;
  const status = 'skipped_precheck' as const;
  finishRun(
    db,
    run.id,
    {
      status,
      precheckExitCode: result.exitCode,
      precheckOutput: result.output,
      error: result.error,
    },
    at,
  );
  return {
    decision: 'skip',
    status,
    ...(infrastructureFailure
      ? { infrastructureError: result.error ?? 'precheck could not execute' }
      : {}),
    run: {
      ...run,
      status,
      precheckExitCode: result.exitCode,
      precheckOutput: result.output,
      error: result.error,
      finishedAt: at,
    },
  };
}

export function markAutomationRunStarted(
  db: Db,
  runId: string,
  sessionId: string | null,
  at = nowMs(),
): void {
  db.update(automationRun)
    .set({ status: 'started', sessionId, startedAt: at, finishedAt: null, error: null })
    .where(eq(automationRun.id, runId))
    .run();
}

export function markAutomationRunWakeFailed(
  db: Db,
  runId: string,
  error: string,
  at = nowMs(),
): void {
  finishRun(db, runId, { status: 'failed', error }, at);
}

export function settleAutomationRun(
  db: Db,
  input: {
    scheduleId?: string;
    sessionId?: string;
    text: string;
    isDirectUserTurn: boolean;
    explicitSilent?: boolean;
    error?: string | null;
    tokensUsed?: number;
    now?: number;
  },
): { status: AutomationRunStatus; suppress: boolean; run: AutomationRunRow | null } {
  const at = input.now ?? nowMs();
  const run = latestAutomationRun(db, {
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.sessionId === undefined && input.scheduleId !== undefined
      ? { scheduleId: input.scheduleId }
      : {}),
  });
  if (run === undefined) return { status: 'completed', suppress: false, run: null };
  const classification = classifyQuietNoop({
    text: input.text,
    isDirectUserTurn: input.isDirectUserTurn,
  });
  const isSilent =
    (classification.kind === 'noop' || input.explicitSilent === true) && input.error == null;
  const status: AutomationRunStatus =
    input.error != null ? 'failed' : isSilent ? 'no_update' : 'completed';
  const suppress = isSilent;
  db.update(automationRun)
    .set({
      status,
      error: input.error ?? null,
      tokensUsed: input.tokensUsed ?? run.tokensUsed,
      finishedAt: at,
    })
    .where(eq(automationRun.id, run.id))
    .run();
  if (status !== 'failed') {
    db.update(schedule)
      .set({
        consecutiveFailures: 0,
        retryCount: 0,
        retryNotBefore: null,
        lastRunStatus: status,
        lastRunError: null,
      })
      .where(eq(schedule.id, run.scheduleId))
      .run();
  }
  return {
    status,
    suppress,
    run: { ...run, status, error: input.error ?? null, finishedAt: at },
  };
}

export function pauseAutomationsOnHumanTakeover(
  db: Db,
  input: { teamId: string; todoId: string },
): { paused: number; scheduleIds: string[] } {
  const rows = db
    .select()
    .from(schedule)
    .where(
      and(
        eq(schedule.teamId, input.teamId),
        eq(schedule.enabled, true),
        eq(schedule.todoId, input.todoId),
      ),
    )
    .all();
  const at = nowMs();
  for (const row of rows) {
    db.update(schedule)
      .set({
        enabled: false,
        nextRunAt: null,
        retryNotBefore: null,
        pausedReason: AUTOMATION_HUMAN_TAKEOVER_REASON,
        lastTriggerKey: clearManualTriggerKeySql(),
      })
      .where(eq(schedule.id, row.id))
      .run();
    const active = db
      .select()
      .from(automationRun)
      .where(
        and(
          eq(automationRun.scheduleId, row.id),
          or(
            eq(automationRun.status, 'accepted'),
            eq(automationRun.status, 'started'),
            eq(automationRun.status, 'timed_out'),
          ),
          isNull(automationRun.finishedAt),
        ),
      )
      .orderBy(desc(automationRun.createdAt), desc(automationRun.id))
      .limit(1)
      .get();
    if (active !== undefined) {
      finishRun(db, active.id, { status: 'paused_human_takeover', error: null }, at);
    } else {
      insertRun(db, row, {
        triggerKind: 'manual',
        status: 'paused_human_takeover',
        now: at,
        finished: true,
      });
    }
  }
  return { paused: rows.length, scheduleIds: rows.map((row) => row.id) };
}
