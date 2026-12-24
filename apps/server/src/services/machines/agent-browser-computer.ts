import type { ComputerActivity } from '@cairn/shared';
import {
  agentBrowserSessionOfScreen,
  workerBrowserScopeKey,
} from '@cairn/shared/agent-browser-session';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { computer, machine, session } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';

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
