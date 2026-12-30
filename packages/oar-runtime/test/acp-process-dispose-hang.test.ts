import { spawn } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { terminateChildProcessTree } from '../src/harnesses/acp/platform.js';
import { AcpProcess } from '../src/harnesses/acp/process.js';

describe('AcpProcess and terminateChildProcessTree detached grandchild teardown', () => {
  test.skipIf(process.platform === 'win32')(
    'AcpProcess.dispose settles promptly and rejects pending RPC when a detached grandchild holds stdout open',
    async () => {
      const childScript = [
        "const { spawn } = require('node:child_process');",
        "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {",
        "  detached: true, stdio: ['ignore', 1, 'ignore'],",
        '});',
        'gc.unref();',
        "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: { gcPid: gc.pid } }) + '\\n');",
        'setInterval(() => {}, 1000);',
      ].join('\n');

      let gcPid = 0;
      let markReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        markReady = resolve;
      });

      const proc = new AcpProcess(
        { command: process.execPath, args: ['-e', childScript], cwd: '/tmp' },
        {
          onNotification(notification) {
            if (notification.method === 'ready') {
              const params = notification.params as { gcPid?: number } | undefined;
              gcPid = params?.gcPid ?? 0;
              markReady();
            }
          },
        },
      );

      try {
        await ready;
        expect(gcPid).toBeGreaterThan(0);
        const pendingRpc = proc.sendRequest('test/hang', {}, 30_000).catch((err) => err as Error);

        const outcome = await Promise.race([
          proc.dispose(150).then((info) => ({ kind: 'disposed' as const, info })),
          new Promise<{ kind: 'timeout' }>((resolve) =>
            setTimeout(() => resolve({ kind: 'timeout' }), 1800),
          ),
        ]);

        expect(outcome.kind).toBe('disposed');
        const rpcError = await pendingRpc;
        expect(rpcError).toBeInstanceOf(Error);
        const exitInfo = await Promise.race([
          proc.whenExited().then((info) => ({ kind: 'exited' as const, info })),
          new Promise<{ kind: 'timeout' }>((resolve) =>
            setTimeout(() => resolve({ kind: 'timeout' }), 500),
          ),
        ]);
        expect(exitInfo.kind).toBe('exited');
      } finally {
        if (gcPid > 0) {
          try {
            process.kill(gcPid, 'SIGKILL');
          } catch {}
        }
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'terminateChildProcessTree bounds wait on POSIX even when opts.onExited never resolves',
    async () => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);",
        ],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          detached: true,
        },
      );
      try {
        await new Promise<void>((resolve, reject) => {
          let buf = '';
          child.stdout?.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('ready')) resolve();
          });
          child.once('error', reject);
          child.once('exit', () => reject(new Error('child exited before ready')));
        });

        const neverResolves = new Promise<void>(() => {});
        const outcome = await Promise.race([
          terminateChildProcessTree(child, 150, {
            platform: process.platform,
            onExited: neverResolves,
          }).then(() => 'settled'),
          new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 1800)),
        ]);

        expect(outcome).toBe('settled');
        expect(child.signalCode).toBe('SIGKILL');
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {}
        }
      }
    },
  );
});
