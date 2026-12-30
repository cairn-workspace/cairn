import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runWorkspaceHook: vi.fn(),
  removeStaleWorktree: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    chmodSync: ((
      path: Parameters<typeof actual.chmodSync>[0],
      mode: Parameters<typeof actual.chmodSync>[1],
    ) => {
      if (String(path).endsWith('fail-chmod.sh')) {
        throw new Error('EPERM: operation not permitted');
      }
      return actual.chmodSync(path, mode);
    }) as typeof actual.chmodSync,
  };
});

vi.mock('../src/workspace/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/workspace/hooks.js')>();
  return {
    ...actual,
    runWorkspaceHook: mocks.runWorkspaceHook,
  };
});

vi.mock('../src/workspace/reclaim.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/workspace/reclaim.js')>();
  return {
    ...actual,
    removeStaleWorktree: mocks.removeStaleWorktree,
  };
});

import { statePaths } from '../src/machine/state.js';
import { materializeSkillDirectory } from '../src/sync/skills-directory.js';
import { runDiskCleanup } from '../src/workspace/disk-cleanup.js';
import { WorkspaceHookError } from '../src/workspace/hooks.js';
import {
  runWorkspaceHookStage,
  type WorkspaceEnvHooksContext,
} from '../src/workspace/setup-env.js';

describe('workspace & skills error visibility (#6365)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    mocks.runWorkspaceHook.mockReset();
    mocks.removeStaleWorktree.mockReset();
    for (const dir of dirs.splice(0)) {
      try {
        chmodSync(dir, 0o700);
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs when removeStaleWorktree fails after a fatal setup hook error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-setup-env-test-'));
    dirs.push(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const workspaceLogs: string[] = [];
    mocks.runWorkspaceHook.mockRejectedValueOnce(
      new WorkspaceHookError(
        {
          name: 'setup',
          status: 'failed',
          exitCode: 1,
          output: 'build failed',
          totalChars: 12,
          ms: 10,
        },
        'setup hook failed',
      ),
    );
    mocks.removeStaleWorktree.mockRejectedValueOnce(new Error('EBUSY: worktree locked'));

    const noop = () => {};
    const ctx: WorkspaceEnvHooksContext = {
      hookTimeoutMs: 5_000,
      logger: {
        raw: noop,
        prefixed: noop,
        supervisor: noop,
        machine: noop,
        step: noop,
        workspace: (line: string) => workspaceLogs.push(line),
        recover: noop,
        wake: noop,
        mcp: noop,
        skills: noop,
        gate: noop,
        trust: noop,
      },
    };

    await expect(runWorkspaceHookStage(ctx, dir, 'setup', null)).rejects.toThrow();
    expect(workspaceLogs.some((line) => line.includes('EBUSY: worktree locked'))).toBe(true);
  });

  it('warns when disk cleanup fails to truncate a read-only log file', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'cairn-disk-cleanup-test-'));
    dirs.push(dir);
    const logsDir = join(dir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const daemonLog = join(logsDir, 'daemon.log');
    writeFileSync(daemonLog, 'some log output\n', 'utf8');
    chmodSync(daemonLog, 0o400);

    const paths = {
      ...statePaths(dir),
      daemonLog,
    };

    await runDiskCleanup({
      paths,
      workspaces: { reclaimFinished: async () => [] },
      groups: ['logs'],
      reclaimableConversationIds: [],
      activeSessionIds: new Set(),
    });
    chmodSync(daemonLog, 0o600);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('disk-cleanup');
  });

  it('records a warning when materializeSkillDirectory fails to chmod an executable file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-skills-dir-test-'));
    dirs.push(dir);
    const warnings: string[] = [];

    materializeSkillDirectory(
      dir,
      [{ path: 'scripts/fail-chmod.sh', content: '#!/bin/sh\necho hi\n', executable: true }],
      warnings,
      'skill-demo',
    );

    expect(warnings.some((line) => line.includes('EPERM: operation not permitted'))).toBe(true);
  });
});
