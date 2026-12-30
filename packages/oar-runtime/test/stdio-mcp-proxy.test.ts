import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { DetachedStdioTransport, lazyStdioMcp } from '../src/mcp/stdio-mcp-proxy.js';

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

describe('lazyStdioMcp close during in-flight connect', () => {
  test('aborts hung startup handshake promptly and kills child process without waiting for connectTimeoutMs', async () => {
    const markerFile = join(tmpdir(), `cairn-stdio-pid-${process.pid}-${Date.now()}.txt`);
    const script = [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(markerFile)}, String(process.pid));`,
      'setInterval(() => {}, 10000);',
    ].join(' ');
    const proxy = lazyStdioMcp(
      {
        slug: 'hung-stdio',
        command: process.execPath,
        args: ['-e', script],
        tools: [{ name: 'ping' }],
      },
      { connectTimeoutMs: 15_000 },
    );

    const pendingCall = proxy.discover().catch((err: unknown) => err);
    const spawned = await waitUntil(() => existsSync(markerFile), 3_000);
    expect(spawned).toBe(true);
    const childPid = Number(readFileSync(markerFile, 'utf8').trim());
    cleanupPids.push(childPid);
    try {
      unlinkSync(markerFile);
    } catch {}
    expect(isAlive(childPid)).toBe(true);

    const closeStart = Date.now();
    const closeResult = await Promise.race([
      Promise.all([proxy.close(), proxy.close()]).then(() => 'closed' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_500)),
    ]);
    const closeElapsed = Date.now() - closeStart;
    expect(closeResult).toBe('closed');
    expect(closeElapsed).toBeLessThan(1_500);
    expect(await waitUntil(() => !isAlive(childPid), 2_000)).toBe(true);

    const err = await pendingCall;
    expect(err).toBeInstanceOf(Error);
    await expect(proxy.discover()).rejects.toThrow(/closed/i);
  });

  test('DetachedStdioTransport rejects start() after close() without spawning', async () => {
    const transport = new DetachedStdioTransport({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 10000)'],
    });
    await transport.close();
    await expect(transport.start()).rejects.toThrow(/closed/i);
    expect(transport.pid).toBeNull();
  });
});
