import type { MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { computer } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';

export const DESKTOP_PROVIDER_REF = 'desktop-rfb';
export const DESKTOP_RUNNER_OUTDATED = 'this computer needs a Cairn update to show its desktop';

export function desktopScopeKey(machineId: string): string {
  return `desktop:${machineId}`;
}

/** True when the runner reports it can serve its own desktop right now. */
export function canStreamDesktop(
  capabilities: Pick<MachineCapabilities, 'desktop'> | null | undefined,
): boolean {
  return capabilities?.desktop?.ready === true;
}

/**
 * Every runner that reports a desktop gets one `desktop` computer, ready or not, so the
 * Computers tab can show the typed reason instead of hiding the frame.
 */
export function syncDesktopComputer(
  db: Db,
  teamId: string,
  machineId: string,
  capabilities: MachineCapabilities | null | undefined,
): void {
  if (capabilities?.desktop === undefined) return;
  const now = nowMs();
  db.insert(computer)
    .values({
      id: newRecordId(),
      teamId,
      scopeKey: desktopScopeKey(machineId),
      machineId,
      kind: 'desktop',
      providerRef: DESKTOP_PROVIDER_REF,
      state: 'running',
      runningSince: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
}

export function desktopComputerOf(db: Pick<Db, 'select'>, machineId: string) {
  return db
    .select()
    .from(computer)
    .where(eq(computer.scopeKey, desktopScopeKey(machineId)))
    .get();
}

export function desktopUnavailableMessage(
  capabilities: Pick<MachineCapabilities, 'desktop'> | null | undefined,
): string {
  const desktop = capabilities?.desktop;
  return desktop === undefined
    ? DESKTOP_RUNNER_OUTDATED
    : `the desktop is unavailable (${desktop.reason ?? 'unknown'})`;
}
