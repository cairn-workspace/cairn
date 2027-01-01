import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcpProcess } from '../src/harnesses/acp/process.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForPidExit(pid: number, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return !isPidAlive(pid);
}

async function waitForPidFile(filePath: string, timeoutMs = 2000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(filePath, 'utf8').trim();
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed > 1) return parsed;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for pid file ${filePath}`);
}

async function raceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe.skipIf(process.platform === 'win32')('AcpProcess.dispose process-tree teardown', () => {
  it('terminates grandchild holding inherited stdio open and settles promptly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-tree-'));
    const pidFile = join(dir, 'grandchild.pid');
    let grandchildPid: number | undefined;
    let proc: AcpProcess | undefined;

    try {
      proc = new AcpProcess({
        command: '/bin/sh',
        args: ['-c', 'sleep 30 & echo $! > "$1"; exec sleep 30', '_', pidFile],
        cwd: dir,
      });

      grandchildPid = await waitForPidFile(pidFile);
      expect(proc.pid).toBeDefined();
      expect(isPidAlive(grandchildPid)).toBe(true);

      const outcome = await raceTimeout(proc.dispose(200), 1500);
      expect(outcome).not.toBe('timeout');
      expect(proc.pid !== undefined && isPidAlive(proc.pid)).toBe(false);
      expect(await waitForPidExit(grandchildPid)).toBe(true);
    } finally {
      if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {}
      }
      if (proc?.pid !== undefined && isPidAlive(proc.pid)) {
        try {
          process.kill(proc.pid, 'SIGKILL');
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escalates to SIGKILL when child and grandchild ignore SIGTERM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-tree-term-'));
    const pidFile = join(dir, 'grandchild.pid');
    let grandchildPid: number | undefined;
    let proc: AcpProcess | undefined;

    try {
      proc = new AcpProcess({
        command: '/bin/sh',
        args: [
          '-c',
          'trap "" TERM; (trap "" TERM; exec sleep 30) & echo $! > "$1"; exec sleep 30',
          '_',
          pidFile,
        ],
        cwd: dir,
      });

      grandchildPid = await waitForPidFile(pidFile);
      expect(proc.pid).toBeDefined();
      expect(isPidAlive(grandchildPid)).toBe(true);

      const outcome = await raceTimeout(proc.dispose(150), 2000);
      expect(outcome).not.toBe('timeout');
      expect(proc.pid !== undefined && isPidAlive(proc.pid)).toBe(false);
      expect(await waitForPidExit(grandchildPid)).toBe(true);
    } finally {
      if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {}
      }
      if (proc?.pid !== undefined && isPidAlive(proc.pid)) {
        try {
          process.kill(proc.pid, 'SIGKILL');
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent across concurrent and repeated dispose calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-tree-idem-'));
    const proc = new AcpProcess({
      command: '/bin/sh',
      args: ['-c', 'exec sleep 30'],
      cwd: dir,
    });

    try {
      const [first, second] = await Promise.all([proc.dispose(200), proc.dispose(200)]);
      const third = await proc.dispose(200);
      expect(first).toEqual(second);
      expect(third).toEqual(first);
      expect(proc.pid !== undefined && isPidAlive(proc.pid)).toBe(false);
    } finally {
      if (proc.pid !== undefined && isPidAlive(proc.pid)) {
        try {
          process.kill(proc.pid, 'SIGKILL');
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('escalates to SIGKILL when leader exits on SIGTERM but grandchild ignores SIGTERM and holds stdio', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-tree-leader-exit-'));
    const pidFile = join(dir, 'grandchild.pid');
    let grandchildPid: number | undefined;
    let proc: AcpProcess | undefined;

    try {
      proc = new AcpProcess({
        command: '/bin/sh',
        args: ['-c', '(trap "" TERM; exec sleep 30) & echo $! > "$1"; exec sleep 30', '_', pidFile],
        cwd: dir,
      });

      grandchildPid = await waitForPidFile(pidFile);
      expect(proc.pid).toBeDefined();
      expect(isPidAlive(grandchildPid)).toBe(true);

      const outcome = await raceTimeout(proc.dispose(150), 1500);
      expect(outcome).not.toBe('timeout');
      expect(proc.pid !== undefined && isPidAlive(proc.pid)).toBe(false);
      expect(await waitForPidExit(grandchildPid)).toBe(true);
    } finally {
      if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {}
      }
      if (proc?.pid !== undefined && isPidAlive(proc.pid)) {
        try {
          process.kill(proc.pid, 'SIGKILL');
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills surviving process-group grandchild when leader already exited before dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-tree-orphan-'));
    const pidFile = join(dir, 'grandchild.pid');
    let grandchildPid: number | undefined;
    let proc: AcpProcess | undefined;

    try {
      proc = new AcpProcess({
        command: '/bin/sh',
        args: ['-c', '(trap "" TERM; exec sleep 30) & echo $! > "$1"; exit 0', '_', pidFile],
        cwd: dir,
      });

      grandchildPid = await waitForPidFile(pidFile);
      if (proc.pid === undefined) throw new Error('expected child pid');
      expect(await waitForPidExit(proc.pid, 1000)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      const outcome = await raceTimeout(proc.dispose(150), 1500);
      expect(outcome).not.toBe('timeout');
      expect(await waitForPidExit(grandchildPid)).toBe(true);
    } finally {
      if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills surviving stdio-detached grandchild after leader exit and close settle before dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-tree-stdio-detached-'));
    const pidFile = join(dir, 'grandchild.pid');
    let grandchildPid: number | undefined;
    let proc: AcpProcess | undefined;

    try {
      proc = new AcpProcess({
        command: '/bin/sh',
        args: [
          '-c',
          '(trap "" TERM; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $! > "$1"; exit 0',
          '_',
          pidFile,
        ],
        cwd: dir,
      });

      const exitInfo = await raceTimeout(proc.whenExited(), 1500);
      expect(exitInfo).not.toBe('timeout');
      grandchildPid = await waitForPidFile(pidFile);
      expect(isPidAlive(grandchildPid)).toBe(true);

      const outcome = await raceTimeout(proc.dispose(150), 1500);
      expect(outcome).not.toBe('timeout');
      expect(await waitForPidExit(grandchildPid, 1000)).toBe(true);
    } finally {
      if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
