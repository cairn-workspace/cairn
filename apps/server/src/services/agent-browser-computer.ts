import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { computer, machine } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';

type ComputerRow = typeof computer.$inferSelect;

const HANDOFF_CLEARED = {
  handoffReason: null,
  handoffStepId: null,
  handoffRequestedAt: null,
} as const;

export const AGENT_BROWSER_PROVIDER_REF = 'agent-browser';

export function agentBrowserScopeKey(chiefId: string): string {
  return `browser:${chiefId}`;
}

export function agentBrowserComputer(
  db: Pick<Db, 'select'>,
  chiefId: string,
): ComputerRow | undefined {
  return db
    .select()
    .from(computer)
    .where(eq(computer.scopeKey, agentBrowserScopeKey(chiefId)))
    .get();
}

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

export function pinAgentBrowserComputer(
  db: Db,
  teamId: string,
  chiefId: string,
  machineId: string,
): void {
  const now = nowMs();
  const existing = agentBrowserComputer(db, chiefId);
  if (existing === undefined) {
    db.insert(computer)
      .values({
        id: newRecordId(),
        teamId,
        scopeKey: agentBrowserScopeKey(chiefId),
        machineId,
        kind: 'browser',
        providerRef: AGENT_BROWSER_PROVIDER_REF,
        state: 'running',
        runningSince: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
    return;
  }
  if (existing.machineId === machineId) return;
  db.update(computer)
    .set({
      machineId,
      screenGeneration: existing.screenGeneration + 1,
      controlHolder: 'none',
      controlLeaseId: null,
      controlLeaseExpiresAt: null,
      controlFence: existing.controlFence + 1,
      ...HANDOFF_CLEARED,
      updatedAt: now,
    })
    .where(eq(computer.id, existing.id))
    .run();
}
