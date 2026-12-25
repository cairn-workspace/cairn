import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REMOTE_RUNNER_SUBDIR } from '@cairn/shared';

export function enrolledMachineId(runnerHome: string): string | null {
  try {
    const saved: unknown = JSON.parse(readFileSync(join(runnerHome, 'machine.json'), 'utf8'));
    const id = (saved as { machineId?: unknown } | null)?.machineId;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

export function resolveDesktopHostMachineId(
  origin: string | null,
  serverPid: number | null,
  appDataDir: string,
): string | null {
  if (origin === null) return null;
  const runnerHome = serverPid === null ? join(appDataDir, REMOTE_RUNNER_SUBDIR) : appDataDir;
  return enrolledMachineId(runnerHome);
}

export function writeRuntimeFile(
  filePath: string,
  payload: { url: string; port: number; token: string },
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  if (process.platform !== 'win32') {
    chmodSync(filePath, 0o600);
  }
}
