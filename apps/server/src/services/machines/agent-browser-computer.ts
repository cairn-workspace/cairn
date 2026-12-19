import type { ComputerActivity } from '@cairn/shared';
import { agentBrowserSessionOfScreen } from '@cairn/shared/agent-browser-session';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { computer, machine } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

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

export function syncAgentBrowserComputers(
  db: Db,
  machineId: string,
  openBrowsers: readonly string[] | undefined,
): boolean {
  if (openBrowsers === undefined) return false;
  const open = new Set(openBrowsers);
  const now = nowMs();
  let changed = false;
  const rows = db
    .select()
    .from(computer)
    .where(and(eq(computer.machineId, machineId), eq(computer.kind, 'browser')))
    .all();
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
