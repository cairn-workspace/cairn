import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DetachedStdioTransport } from '../src/mcp/stdio-mcp-proxy.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

async function waitForPidFile(filePath: string, timeoutMs = 2000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed = Number(readFileSync(filePath, 'utf8').trim());
      if (Number.isInteger(parsed) && parsed > 1) return parsed;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for pid file ${filePath}`);
}

describe.skipIf(process.platform === 'win32')(
  'DetachedStdioTransport.close process-group cleanup (#5628)',
  () => {
    it('kills surviving grandchild in detached process group after wrapper exits with exitCode 0', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-stdio-pgid-'));
      const pidFile = join(dir, 'gc.pid');
      let gcPid: number | undefined;
      let rootPid: number | null = null;

      try {
        const transport = new DetachedStdioTransport({
          command: '/bin/sh',
          args: ['-c', 'sleep 30 & echo $! > "$1"; exit 0', '_', pidFile],
        });
        await transport.start();
        rootPid = transport.pid;
        gcPid = await waitForPidFile(pidFile);

        expect(rootPid).not.toBeNull();
        const parentExited = await waitUntil(() => rootPid !== null && !isPidAlive(rootPid), 1500);
        expect(parentExited).toBe(true);
        expect(isPidAlive(gcPid)).toBe(true);

        await transport.close();
        const gcDead = await waitUntil(() => gcPid !== undefined && !isPidAlive(gcPid), 500);
        expect(gcDead).toBe(true);
      } finally {
        if (gcPid !== undefined && isPidAlive(gcPid)) {
          try {
            process.kill(gcPid, 'SIGKILL');
          } catch {}
        }
        if (rootPid !== null) {
          try {
            process.kill(-rootPid, 'SIGKILL');
          } catch {}
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('kills surviving grandchild even after child close event has cleared this.child', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-stdio-pgid-closed-'));
      const pidFile = join(dir, 'gc.pid');
      let gcPid: number | undefined;
      let rootPid: number | null = null;

      try {
        const transport = new DetachedStdioTransport({
          command: '/bin/sh',
          args: [
            '-c',
            'sleep 30 </dev/null >/dev/null 2>&1 & echo $! > "$1"; exit 0',
            '_',
            pidFile,
          ],
        });
        let closedEventFired = false;
        transport.onclose = () => {
          closedEventFired = true;
        };
        await transport.start();
        rootPid = transport.pid;
        gcPid = await waitForPidFile(pidFile);

        const sawClose = await waitUntil(() => closedEventFired, 1500);
        expect(sawClose).toBe(true);
        expect(transport.pid).toBeNull();
        expect(isPidAlive(gcPid)).toBe(true);

        await transport.close();
        const gcDead = await waitUntil(() => gcPid !== undefined && !isPidAlive(gcPid), 500);
        expect(gcDead).toBe(true);

        await transport.close();
      } finally {
        if (gcPid !== undefined && isPidAlive(gcPid)) {
          try {
            process.kill(gcPid, 'SIGKILL');
          } catch {}
        }
        if (rootPid !== null) {
          try {
            process.kill(-rootPid, 'SIGKILL');
          } catch {}
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
