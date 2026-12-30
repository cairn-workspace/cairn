import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

export interface DesktopHostRuntimeFilePayload {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly pid?: number;
  readonly appDataDir?: string;
  readonly runtimeVersion?: string;
  readonly entryPath?: string;
}

export function writeRuntimeFile(filePath: string, payload: DesktopHostRuntimeFilePayload): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(
    tmpPath,
    `${JSON.stringify(payload, null, 2)}
`,
    {
      encoding: 'utf8',
      mode: 0o600,
    },
  );
  if (process.platform !== 'win32') {
    chmodSync(tmpPath, 0o600);
  }
  renameSync(tmpPath, filePath);
}

export function removeRuntimeFile(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    return;
  }
}
