import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { posix, win32 } from 'node:path';
import {
  ACCESS_TOKEN_FILE_NAME,
  formatAccessTokenFile,
  parseAccessTokenFile,
} from '../../tools/access-token-file.js';

const DEFAULT_LOCAL_SERVER_PORT = 8787;

function probePortFree(port: number, host: string): Promise<number | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(null));
    server.listen({ port, host, exclusive: true }, () => {
      const address = server.address();
      const bound = address !== null && typeof address !== 'string' ? address.port : null;
      server.close(() => resolve(bound));
    });
  });
}

export async function allocatePreferredServerPort(
  preferredPort: number = DEFAULT_LOCAL_SERVER_PORT,
): Promise<number> {
  if (Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort <= 65535) {
    const loopbackFree = await probePortFree(preferredPort, '127.0.0.1');
    if (loopbackFree === preferredPort) {
      const wildcardFree = await probePortFree(preferredPort, '0.0.0.0');
      if (wildcardFree === preferredPort) return preferredPort;
    }
  }
  const ephemeral = await probePortFree(0, '0.0.0.0');
  if (ephemeral === null) {
    throw new Error('Failed to bind 0.0.0.0:0 for local Cairn server');
  }
  return ephemeral;
}

export function ensureSidecarAccessToken(
  homeDir: string,
  fs: {
    readText(filePath: string): string | null;
    writeTextPrivate(filePath: string, content: string): void;
  },
  platform: 'darwin' | 'win32' | 'linux',
): string {
  const pathLib = platform === 'win32' ? win32 : posix;
  const tokenPath = pathLib.join(homeDir, ACCESS_TOKEN_FILE_NAME);
  const existing = fs.readText(tokenPath);
  if (existing !== null) {
    const parsed = parseAccessTokenFile(existing);
    if (parsed !== null) return parsed;
  }
  const generated = randomBytes(32).toString('hex');
  fs.writeTextPrivate(tokenPath, formatAccessTokenFile(generated));
  return generated;
}

export function warnSidecar(
  action: string,
  err: unknown,
  meta?: Readonly<Record<string, unknown>>,
): void {
  if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return;
  console.warn(`[sidecar] ${action}`, {
    ...meta,
    err: err instanceof Error ? err.message : String(err),
  });
}

export function runSidecarBestEffort(
  action: string,
  fn: () => void,
  meta?: Readonly<Record<string, unknown>>,
): void {
  try {
    fn();
  } catch (err) {
    warnSidecar(action, err, meta);
  }
}

export function killProcessGroupOnHost(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      warnSidecar('failed to signal process group', err, { pid: -pid, signal });
    }
  }
  runSidecarBestEffort('failed to signal process', () => process.kill(pid, signal), {
    pid,
    signal,
  });
}

export function signalProcessAndChild(
  signal: NodeJS.Signals,
  pid: number,
  killGroup: (p: number, s: NodeJS.Signals) => void,
  killChild: (s: NodeJS.Signals) => void,
): void {
  runSidecarBestEffort(`failed to ${signal} process group`, () => killGroup(pid, signal), { pid });
  runSidecarBestEffort(`failed to ${signal} child`, () => killChild(signal), { pid });
}

export function resolvePlatform(
  platform: NodeJS.Platform = process.platform,
): 'darwin' | 'win32' | 'linux' {
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'win32';
  return 'linux';
}

export function pathLibForPlatform(
  platform: 'darwin' | 'win32' | 'linux',
): typeof posix | typeof win32 {
  return platform === 'win32' ? win32 : posix;
}

export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function tryReadJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
