import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { runGitOk } from '../src/git.js';
import {
  processAlive,
  settleCustomShipOutcome,
  workspaceGitReceipt,
} from '../src/oar-git-receipt.js';
import type { WorkspaceManager } from '../src/workspace.js';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

async function prepareRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cairn-ship-settle-'));
  tmpDirs.push(root);
  const originDir = join(root, 'origin.git');
  const workDir = join(root, 'work');
  await runGitOk(['init', '--bare', '-b', 'main', originDir]);
  await runGitOk(['clone', originDir, workDir]);
  await runGitOk(['config', 'user.name', 'Test'], { cwd: workDir });
  await runGitOk(['config', 'user.email', 'test@example.com'], { cwd: workDir });
  writeFileSync(join(workDir, 'README.md'), 'init\n');
  await runGitOk(['add', 'README.md'], { cwd: workDir });
  await runGitOk(['commit', '-m', 'init'], { cwd: workDir });
  await runGitOk(['push', '-u', 'origin', 'main'], { cwd: workDir });
  const beforeSha = (await runGitOk(['rev-parse', 'HEAD'], { cwd: workDir })).trim();
  const gitDir = (await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd: workDir })).trim();
  return { workDir, gitDir, beforeRefs: new Map([['main', beforeSha]]) };
}

function stubManager(cwd: string): WorkspaceManager {
  return {
    listChangedFiles: async () => [],
    aheadCount: async () => 0,
    pushBranch: async () => ({ pushed: true, reason: null }),
    worktreePath: () => cwd,
  } as never;
}

describe('settleCustomShipOutcome', () => {
  test('treats non-positive pid in running ship outcome as dead instead of hanging', async () => {
    const { workDir, gitDir, beforeRefs } = await prepareRepo();
    const startedAt = Date.now() - 1000;
    writeFileSync(
      join(gitDir, 'cairn-ship-outcome.json'),
      JSON.stringify({ state: 'running', pid: 0, at: Date.now() }),
    );

    const outcome = await Promise.race([
      workspaceGitReceipt({
        cwd: workDir,
        branch: 'main',
        baseBranch: 'main',
        sessionId: 'sess_pid0',
        prompt: 'ship',
        commitIdentity: undefined,
        workspaces: stubManager(workDir),
        ship: {
          spec: { shipId: 'ship_pid0', targetBranch: 'main', customInstruction: true },
          beforeRefs,
          startedAt,
        },
      }),
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 1500)),
    ]);

    expect(outcome).not.toBe('HUNG');
  });

  test.runIf(process.platform === 'linux')(
    'treats Linux zombie pid in running ship outcome as dead instead of hanging',
    async () => {
      const { workDir, gitDir, beforeRefs } = await prepareRepo();
      const parent = spawn(
        'python3',
        [
          '-c',
          'import os, time; pid = os.fork();\nif pid == 0: os._exit(0)\nprint(pid, flush=True)\ntime.sleep(30)',
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );

      try {
        const zombiePid = await new Promise<number>((resolve, reject) => {
          parent.stdout.once('data', (chunk) => {
            const parsed = Number.parseInt(String(chunk).trim(), 10);
            if (Number.isInteger(parsed) && parsed > 0) resolve(parsed);
            else reject(new Error(`invalid pid: ${String(chunk)}`));
          });
          parent.once('error', reject);
        });

        await new Promise((resolve) => setTimeout(resolve, 100));

        const startedAt = Date.now() - 1000;
        writeFileSync(
          join(gitDir, 'cairn-ship-outcome.json'),
          JSON.stringify({ state: 'running', pid: zombiePid, at: Date.now() }),
        );

        const outcome = await Promise.race([
          workspaceGitReceipt({
            cwd: workDir,
            branch: 'main',
            baseBranch: 'main',
            sessionId: 'sess_zombie',
            prompt: 'ship',
            commitIdentity: undefined,
            workspaces: stubManager(workDir),
            ship: {
              spec: { shipId: 'ship_zombie', targetBranch: 'main', customInstruction: true },
              beforeRefs,
              startedAt,
            },
          }),
          new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 1500)),
        ]);

        expect(outcome).not.toBe('HUNG');
      } finally {
        parent.kill('SIGKILL');
      }
    },
  );

  test('processAlive rejects non-positive and non-integer pids', () => {
    expect(processAlive(0)).toBe(false);
    expect(processAlive(-1)).toBe(false);
    expect(processAlive(1.5)).toBe(false);
    expect(processAlive(Number.NaN)).toBe(false);
    expect(processAlive(process.pid)).toBe(true);
  });

  test('re-reads outcome after process exit so a finished write is not misreported as interrupted', async () => {
    let calls = 0;
    const at = Date.now();
    const outcome = await settleCustomShipOutcome('/unused', at - 1000, {
      isAlive: () => false,
      readRecord: async () => {
        calls += 1;
        if (calls === 1) return { kind: 'running', pid: 999999, at };
        return { kind: 'finished', outcome: { exitCode: 0, at: at + 10, tail: 'merged' } };
      },
    });

    expect(calls).toBe(2);
    expect(outcome).toEqual({ exitCode: 0, at: at + 10, tail: 'merged' });
  });

  test('stops polling after timeoutMs when a running process never exits', async () => {
    const at = Date.now();
    const outcome = await settleCustomShipOutcome('/unused', at - 1000, {
      pollMs: 15,
      timeoutMs: 50,
      isAlive: () => true,
      readRecord: async () => ({ kind: 'running', pid: process.pid, at }),
    });

    expect(outcome).toEqual({ exitCode: null, at, tail: '' });
  });

  test('stops polling promptly when AbortSignal fires', async () => {
    const at = Date.now();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);

    const started = Date.now();
    const outcome = await settleCustomShipOutcome('/unused', at - 1000, {
      pollMs: 5_000,
      timeoutMs: 30_000,
      signal: controller.signal,
      isAlive: () => true,
      readRecord: async () => ({ kind: 'running', pid: process.pid, at }),
    });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(outcome).toEqual({ exitCode: null, at, tail: '' });
  });
});
