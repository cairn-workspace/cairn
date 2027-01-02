import { type ChildProcess, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { terminateChildProcessTree } from '../src/harnesses/acp/platform.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readPidFileIfPresent(path: string): number | undefined {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

describe('AcpProcess.dispose shutdown timer ref parity', () => {
  it.skipIf(process.platform === 'win32')(
    'completes await proc.dispose() and SIGKILLs SIGTERM-ignoring grandchild when no other ref handles exist',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-dispose-unref-gc-'));
      const pidFile = join(dir, 'gc.pid');
      const scriptFile = join(dir, 'host.mjs');
      const processModuleUrl = new URL('../src/harnesses/acp/process.ts', import.meta.url).href;
      const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
      let grandchildPid: number | undefined;

      try {
        writeFileSync(
          scriptFile,
          [
            `import { readFileSync } from 'node:fs';`,
            `import { AcpProcess } from ${JSON.stringify(processModuleUrl)};`,
            `const pidFile = ${JSON.stringify(pidFile)};`,
            `const dir = ${JSON.stringify(dir)};`,
            `const proc = new AcpProcess({`,
            `  command: '/bin/sh',`,
            `  args: [`,
            `    '-c',`,
            `    '(trap "" TERM; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $! > "$1"; exit 0',`,
            `    '_',`,
            `    pidFile,`,
            `  ],`,
            `  cwd: dir,`,
            `});`,
            `await proc.whenExited();`,
            `const deadline = Date.now() + 1500;`,
            `while (Date.now() < deadline) {`,
            `  try {`,
            `    if (readFileSync(pidFile, 'utf8').trim().length > 0) break;`,
            `  } catch {}`,
            `  await new Promise((r) => setTimeout(r, 20));`,
            `}`,
            `await proc.dispose(150);`,
            `process.stdout.write('DISPOSE_COMPLETED_CLEANLY\\n');`,
          ].join('\n'),
        );

        const result = spawnSync(tsxBin, [scriptFile], {
          cwd: process.cwd(),
          encoding: 'utf8',
          timeout: 10_000,
        });

        grandchildPid = readPidFileIfPresent(pidFile);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('DISPOSE_COMPLETED_CLEANLY');
        expect(grandchildPid).toBeDefined();
        expect(isPidAlive(grandchildPid as number)).toBe(false);
      } finally {
        if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
          try {
            process.kill(grandchildPid, 'SIGKILL');
          } catch {}
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps escalate timer refd during terminateChildProcessTree() when child handle is unrefd and ignores SIGTERM',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-dispose-unref-child-'));
      const pidFile = join(dir, 'child.pid');
      const scriptFile = join(dir, 'host-child.mjs');
      const platformModuleUrl = new URL('../src/harnesses/acp/platform.ts', import.meta.url).href;
      const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
      let childPid: number | undefined;

      try {
        writeFileSync(
          scriptFile,
          [
            `import { spawn } from 'node:child_process';`,
            `import { writeFileSync } from 'node:fs';`,
            `import { terminateChildProcessTree } from ${JSON.stringify(platformModuleUrl)};`,
            `const pidFile = ${JSON.stringify(pidFile)};`,
            `const child = spawn('/bin/sh', ['-c', 'trap "" TERM; exec sleep 30'], {`,
            `  detached: true,`,
            `  stdio: 'ignore',`,
            `});`,
            `writeFileSync(pidFile, String(child.pid ?? ''));`,
            `await new Promise((r) => setTimeout(r, 80));`,
            `child.unref();`,
            `await terminateChildProcessTree(child, 150);`,
            `process.stdout.write('TERMINATE_COMPLETED_CLEANLY\\n');`,
          ].join('\n'),
        );

        const result = spawnSync(tsxBin, [scriptFile], {
          cwd: process.cwd(),
          encoding: 'utf8',
          timeout: 10_000,
        });

        childPid = readPidFileIfPresent(pidFile);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('TERMINATE_COMPLETED_CLEANLY');
        expect(childPid).toBeDefined();
        expect(isPidAlive(childPid as number)).toBe(false);
      } finally {
        if (childPid !== undefined && isPidAlive(childPid)) {
          try {
            process.kill(-childPid, 'SIGKILL');
          } catch {
            try {
              process.kill(childPid, 'SIGKILL');
            } catch {}
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('keeps win32 grace timer refd and clears it in finally', async () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 424242,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    }) as unknown as ChildProcess;

    const observedTimers: NodeJS.Timeout[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = realSetTimeout(fn, ms, ...args);
      observedTimers.push(timer);
      return timer;
    }) as typeof setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    try {
      await terminateChildProcessTree(fakeChild, 30, {
        platform: 'win32',
        runTaskkill: async () => {},
        isExited: () => false,
        onExited: new Promise<void>(() => {}),
      });

      expect(observedTimers.length).toBeGreaterThanOrEqual(1);
      for (const timer of observedTimers) {
        expect(timer.hasRef()).toBe(true);
      }
      expect(clearTimeoutSpy).toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });
});
