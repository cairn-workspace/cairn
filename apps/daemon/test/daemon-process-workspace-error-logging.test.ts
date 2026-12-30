import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ProcessTree } from '../src/machine/process-tree.js';
import { measureDirectoryBytesLowPriority } from '../src/workspace/worktree-catalog.js';

const tempDirs: string[] = [];
const lockedDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of lockedDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('daemon process-tree and worktree-catalog error logging (#6365)', () => {
  test('measureDirectoryBytesLowPriority logs warning on non-ENOENT lstat errors', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-wt-errlog-'));
    tempDirs.push(root);
    const sub = join(root, 'no-exec');
    mkdirSync(sub);
    const child = join(sub, 'file.txt');
    writeFileSync(child, 'hello', 'utf8');
    chmodSync(sub, 0o400);
    lockedDirs.push(sub);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await measureDirectoryBytesLowPriority(root);

    expect(warn).toHaveBeenCalledWith(
      '[worktree-catalog] failed to stat entry',
      expect.objectContaining({ path: child }),
    );
  });

  test('ProcessTree logs warning on non-ESRCH kill failure and ignores ESRCH', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: 'ignore',
    });
    const pid = child.pid;
    expect(pid).toBeDefined();
    if (pid === undefined) return;
    const realKill = process.kill.bind(process);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let mode: 'EPERM' | 'ESRCH' = 'EPERM';
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error(mode), { code: mode });
      });

      const tree = new ProcessTree(pid, { env: 'CAIRN_TEST_MARKER', value: '1' }, 1);
      await tree.kill();

      expect(warn).toHaveBeenCalledWith(
        '[process-tree] failed to signal process',
        expect.objectContaining({ pid: -pid, signal: 'SIGTERM' }),
      );

      warn.mockClear();
      mode = 'ESRCH';
      await tree.kill();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      try {
        realKill(pid, 'SIGKILL');
      } catch {}
    }
  });
});
