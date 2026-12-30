import { afterEach, describe, expect, test } from 'vitest';
import { DetachedStdioTransport } from '../src/mcp/stdio-mcp-proxy.js';

const cleanupPids: number[] = [];

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}

afterEach(() => {
  for (const pid of cleanupPids.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
});

describe('DetachedStdioTransport process group cleanup (#5882)', () => {
  test.skipIf(process.platform === 'win32')(
    'kills detached grandchild in process group even after parent exits with exitCode 0',
    async () => {
      const script = [
        "const { spawn } = require('node:child_process');",
        "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'ignore'] });",
        "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'gc', params: { gcPid: gc.pid, parentPid: process.pid } }) + '\\n');",
        'setTimeout(() => process.exit(0), 20);',
      ].join(' ');

      const transport = new DetachedStdioTransport({
        command: process.execPath,
        args: ['-e', script],
      });

      let gcPid = 0;
      let parentPid = 0;
      const gotPid = new Promise<void>((resolve) => {
        transport.onmessage = (msg) => {
          const params = (msg as { params?: { gcPid?: number; parentPid?: number } }).params;
          if (params?.gcPid && params?.parentPid) {
            gcPid = params.gcPid;
            parentPid = params.parentPid;
            cleanupPids.push(parentPid, gcPid);
            resolve();
          }
        };
      });

      await transport.start();
      await gotPid;
      expect(await waitUntil(() => !isAlive(parentPid))).toBe(true);
      expect(isAlive(gcPid)).toBe(true);

      await transport.close();
      expect(await waitUntil(() => !isAlive(gcPid))).toBe(true);
      await transport.close();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'retains PGID across child close event and kills detached grandchild with closed stdio',
    async () => {
      const script = [
        "const { spawn } = require('node:child_process');",
        "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });",
        "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'gc', params: { gcPid: gc.pid, parentPid: process.pid } }) + '\\n');",
        'process.exit(0);',
      ].join(' ');

      const transport = new DetachedStdioTransport({
        command: process.execPath,
        args: ['-e', script],
      });

      let gcPid = 0;
      let parentPid = 0;
      let sawOnClose = false;
      const closedPromise = new Promise<void>((resolve) => {
        transport.onclose = () => {
          sawOnClose = true;
          resolve();
        };
      });
      const gotPid = new Promise<void>((resolve) => {
        transport.onmessage = (msg) => {
          const params = (msg as { params?: { gcPid?: number; parentPid?: number } }).params;
          if (params?.gcPid && params?.parentPid) {
            gcPid = params.gcPid;
            parentPid = params.parentPid;
            cleanupPids.push(parentPid, gcPid);
            resolve();
          }
        };
      });

      await transport.start();
      await gotPid;
      await closedPromise;
      expect(sawOnClose).toBe(true);
      expect(transport.pid).toBeNull();
      expect(isAlive(gcPid)).toBe(true);

      await transport.close();
      expect(await waitUntil(() => !isAlive(gcPid))).toBe(true);
    },
  );
});
