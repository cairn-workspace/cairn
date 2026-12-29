import type { ComputerActivity, ComputerRecord, MachineBrowserEnsureResult } from '@cairn/shared';
import {
  agentBrowserSessionOfScreen,
  workerBrowserScopeKey,
} from '@cairn/shared/agent-browser-session';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { computer, machine, session } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { machineRowDisplayName } from './machine-display.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { requestRunnerReply } from './runner-replies.js';

export function canStreamAgentBrowser(db: Pick<Db, 'select'>, machineId: string): boolean {
  return (
    db
      .select()
      .from(machine)
      .where(eq(machine.id, machineId))
      .get()
      ?.capabilities?.machineTools?.some(
        (tool) => tool.name === 'browser_navigate' && tool.ready,
      ) === true
  );
}

export function readAgentBrowserActivity(
  _db: Pick<Db, 'select'>,
  _scopeKey: string,
  _machineId: string,
  _now: number = nowMs(),
): ComputerActivity | null {
  return null;
}

export function defaultBrowserScopeKey(machineId: string): string {
  return `browser:machine-${machineId}`;
}

export interface EnsureMachineBrowserResponse {
  computer: ComputerRecord;
  created: boolean;
}

const ENSURE_BROWSER_TIMEOUT_MS = 30_000;
const inFlightEnsureByHub = new WeakMap<
  MachineWakeHub,
  Map<string, Promise<EnsureMachineBrowserResponse>>
>();

function toComputerRecord(
  db: Pick<Db, 'select'>,
  row: typeof computer.$inferSelect,
  machineRow: typeof machine.$inferSelect,
): ComputerRecord {
  return {
    id: row.id,
    kind: row.kind,
    scopeKey: row.scopeKey,
    state: machineRow.online ? row.state : 'stopped',
    controlHolder: row.controlHolder,
    handoffReason: row.handoffReason,
    machine: {
      id: machineRow.id,
      name: machineRowDisplayName(machineRow),
      online: machineRow.online,
    },
    activity:
      row.kind === 'browser' ? readAgentBrowserActivity(db, row.scopeKey, row.machineId) : null,
  };
}

async function runEnsureMachineBrowser(
  ctx: { db: Db; machineHub: MachineWakeHub },
  teamId: string,
  machineId: string,
): Promise<EnsureMachineBrowserResponse> {
  const machineRow = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId)))
    .get();
  if (!machineRow) throw new HttpError(404, 'machine not found');
  if (!machineRow.online || !ctx.machineHub.isConnected(machineId)) {
    throw new HttpError(409, 'machine is offline');
  }

  const running = ctx.db
    .select()
    .from(computer)
    .where(
      and(
        eq(computer.teamId, teamId),
        eq(computer.machineId, machineId),
        eq(computer.kind, 'browser'),
        eq(computer.state, 'running'),
      ),
    )
    .orderBy(desc(computer.updatedAt))
    .get();
  if (running) {
    return { computer: toComputerRecord(ctx.db, running, machineRow), created: false };
  }

  const scopeKey = defaultBrowserScopeKey(machineId);
  const outcome = await requestRunnerReply<MachineBrowserEnsureResult, { status: 'timeout' }>(
    ctx.machineHub,
    machineId,
    'browser-ensure',
    { type: 'browser.ensure', scopeKey },
    { ms: ENSURE_BROWSER_TIMEOUT_MS, outcome: { status: 'timeout' } },
  );
  if ('status' in outcome) {
    if (outcome.status === 'offline') throw new HttpError(409, 'machine is offline');
    throw new HttpError(504, 'timed out starting app browser');
  }
  if (!outcome.ok) {
    throw new HttpError(502, outcome.error);
  }

  const now = nowMs();
  const existing = ctx.db
    .select()
    .from(computer)
    .where(
      and(
        eq(computer.teamId, teamId),
        eq(computer.machineId, machineId),
        eq(computer.kind, 'browser'),
        eq(computer.scopeKey, scopeKey),
      ),
    )
    .get();
  if (existing) {
    ctx.db
      .update(computer)
      .set({ state: 'running', runningSince: now, updatedAt: now })
      .where(eq(computer.id, existing.id))
      .run();
    return {
      computer: toComputerRecord(
        ctx.db,
        { ...existing, state: 'running', runningSince: now, updatedAt: now },
        machineRow,
      ),
      created: true,
    };
  }

  const id = newRecordId();
  ctx.db
    .insert(computer)
    .values({
      id,
      teamId,
      scopeKey,
      machineId,
      kind: 'browser',
      providerRef: 'agent-browser',
      state: 'running',
      runningSince: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const inserted = ctx.db.select().from(computer).where(eq(computer.id, id)).get();
  if (!inserted) throw new HttpError(500, 'failed to register browser computer');
  return { computer: toComputerRecord(ctx.db, inserted, machineRow), created: true };
}

export function ensureMachineBrowser(
  ctx: { db: Db; machineHub: MachineWakeHub },
  teamId: string,
  machineId: string,
): Promise<EnsureMachineBrowserResponse> {
  let inFlight = inFlightEnsureByHub.get(ctx.machineHub);
  if (!inFlight) {
    inFlight = new Map();
    inFlightEnsureByHub.set(ctx.machineHub, inFlight);
  }
  const activeMap = inFlight;
  const key = `${teamId}:${machineId}`;
  const active = activeMap.get(key);
  if (active) return active;
  const pending = runEnsureMachineBrowser(ctx, teamId, machineId).finally(() => {
    if (activeMap.get(key) === pending) activeMap.delete(key);
  });
  activeMap.set(key, pending);
  return pending;
}

const RECENT_WORKER_SESSIONS = 200;

function registerWorkerBrowsers(
  db: Db,
  teamId: string,
  machineId: string,
  unknown: ReadonlySet<string>,
  now: number,
): boolean {
  if (unknown.size === 0) return false;
  const scopes = db
    .select({ id: session.id })
    .from(session)
    .where(and(eq(session.teamId, teamId), eq(session.machineId, machineId)))
    .orderBy(desc(session.updatedAt))
    .limit(RECENT_WORKER_SESSIONS)
    .all()
    .map(({ id }) => workerBrowserScopeKey(id))
    .filter((scopeKey) => unknown.has(agentBrowserSessionOfScreen(scopeKey)));
  for (const scopeKey of scopes) {
    db.insert(computer)
      .values({
        id: newRecordId(),
        teamId,
        scopeKey,
        machineId,
        kind: 'browser',
        providerRef: 'agent-browser',
        state: 'running',
        runningSince: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
  }
  return scopes.length > 0;
}

export function syncAgentBrowserComputers(
  db: Db,
  teamId: string,
  machineId: string,
  openBrowsers: readonly string[] | undefined,
): boolean {
  if (openBrowsers === undefined) return false;
  const open = new Set(openBrowsers);
  const now = nowMs();
  const rows = db
    .select()
    .from(computer)
    .where(and(eq(computer.machineId, machineId), eq(computer.kind, 'browser')))
    .all();
  const known = new Set(rows.map((row) => agentBrowserSessionOfScreen(row.scopeKey)));
  const unknown = new Set(openBrowsers.filter((name) => !known.has(name)));
  let changed = registerWorkerBrowsers(db, teamId, machineId, unknown, now);
  for (const row of rows) {
    const isOpen = open.has(agentBrowserSessionOfScreen(row.scopeKey));
    const state = isOpen ? 'running' : 'stopped';
    if (row.state === state) continue;
    db.update(computer)
      .set({
        state,
        ...(state === 'running' ? { runningSince: now } : {}),
        updatedAt: now,
      })
      .where(eq(computer.id, row.id))
      .run();
    changed = true;
  }
  return changed;
}
