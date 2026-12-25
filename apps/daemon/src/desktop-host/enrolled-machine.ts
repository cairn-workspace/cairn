import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REMOTE_RUNNER_SUBDIR } from '@cairn/shared';

export function enrolledMachineId(
  paths: { appDataDir: string },
  running: { origin: string | null; serverPid: number | null },
): string | null {
  if (running.origin === null) return null;
  const runnerHome =
    running.serverPid === null ? join(paths.appDataDir, REMOTE_RUNNER_SUBDIR) : paths.appDataDir;
  try {
    const saved: unknown = JSON.parse(readFileSync(join(runnerHome, 'machine.json'), 'utf8'));
    const id = (saved as { machineId?: unknown } | null)?.machineId;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}
