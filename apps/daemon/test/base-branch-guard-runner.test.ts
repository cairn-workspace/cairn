import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import type { OarWorkerRunInput } from '../src/runtime/oar/worker-adapter.js';
import { commitEnv, runGitOk } from '../src/workspace/git/index.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { IDENTITY, runFrames, seedBareMirror } from './ship-harness.js';
import { testTempDir } from './test-temp-dir.js';

const SHIP = { shipId: 'ship_guard_1', targetBranch: 'main', customInstruction: false } as const;

function frame(
  sessionId: string,
  workspace: Record<string, unknown>,
  runEpoch: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'oar.worker',
    sessionId,
    runtime: 'antigravity',
    prompt: `turn ${runEpoch}`,
    workspace,
    runEpoch,
    clientMessageId: `cm-${runEpoch}`,
    commitIdentity: IDENTITY,
    ...extra,
  };
}

function workerGit(
  event: OarWorkerRunInput,
  cwd: string,
  args: string[],
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env: { ...process.env, ...event.env } },
      (error, _stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        resolve({ code, stderr });
      },
    );
  });
}

describe('worker turns never move the base branch outside a ship turn', () => {
  beforeEach(() => {
    stubOutInheritedGitConfig();
  });

  test('github project: normal and rework turns push only the task branch, a ship turn pushes main', async () => {
    const tmpRoot = testTempDir('base-guard-gh-');
    const home = join(tmpRoot, 'home');
    const workspacesRoot = join(tmpRoot, 'workspaces');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspacesRoot, { recursive: true });
    const { mirrorDir } = await seedBareMirror(tmpRoot);
    const sid = 'sess_guard_gh_0000001';
    const workspace = {
      repoKind: 'github',
      projectId: 'proj-guard-gh',
      cloneUrl: mirrorDir,
      baseBranch: 'main',
    };
    const outcome: Record<string, { code: number | null; stderr: string }> = {};

    await runFrames(
      home,
      workspacesRoot,
      [
        frame(sid, workspace, 1),
        frame(sid, workspace, 2, { ship: SHIP }),
        frame(sid, workspace, 3),
      ],
      async (event) => {
        const cwd = event.cwd!;
        fs.writeFileSync(join(cwd, `turn-${event.runEpoch}.txt`), `turn ${event.runEpoch}\n`);
        await workerGit(event, cwd, ['add', '-A']);
        expect((await workerGit(event, cwd, ['commit', '-m', `turn ${event.runEpoch}`])).code).toBe(
          0,
        );
        const taskPush = await workerGit(event, cwd, [
          'push',
          'origin',
          `HEAD:refs/heads/cairn/task-${sid}`,
        ]);
        const mainPush = await workerGit(event, cwd, ['push', 'origin', 'HEAD:refs/heads/main']);
        outcome[`task-${event.runEpoch}`] = taskPush;
        outcome[`main-${event.runEpoch}`] = mainPush;
        if (event.runEpoch === 2) {
          outcome.mainHeadAfterShip = {
            code: 0,
            stderr: await runGitOk(['rev-parse', 'refs/heads/main'], { cwd: mirrorDir }),
          };
        }
      },
    );

    expect(outcome['task-1']?.code).toBe(0);
    expect(outcome['main-1']?.code).not.toBe(0);
    expect(outcome['main-1']?.stderr).toContain('tell the owner the change is ready to merge');
    expect(outcome['main-2']?.code).toBe(0);
    expect(outcome['task-3']?.code).toBe(0);
    expect(outcome['main-3']?.code).not.toBe(0);
    expect(outcome['main-3']?.stderr).toContain('merge step');
    const mainFiles = await runGitOk(['ls-tree', '--name-only', 'refs/heads/main'], {
      cwd: mirrorDir,
    });
    expect(mainFiles).toContain('turn-1.txt');
    expect(mainFiles).toContain('turn-2.txt');
    expect(mainFiles).not.toContain('turn-3.txt');
  });

  test('local project: the shared repo and the owner checkout keep their base ref outside a ship turn', async () => {
    const tmpRoot = testTempDir('base-guard-local-');
    const home = join(tmpRoot, 'home');
    const workspacesRoot = join(tmpRoot, 'workspaces');
    const ownerDir = join(tmpRoot, 'owner');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspacesRoot, { recursive: true });
    fs.mkdirSync(ownerDir, { recursive: true });
    await runGitOk(['init', '-b', 'main'], { cwd: ownerDir });
    fs.writeFileSync(join(ownerDir, 'README.md'), '# owner\n');
    await runGitOk(['add', '-A'], { cwd: ownerDir });
    await runGitOk(['commit', '-m', 'init'], { cwd: ownerDir, env: commitEnv(IDENTITY) });
    const ownerHead = await runGitOk(['rev-parse', 'HEAD'], { cwd: ownerDir });
    const sid = 'sess_guard_loc_000001';
    const workspace = {
      repoKind: 'local',
      projectId: 'proj-guard-local',
      localPath: ownerDir,
      baseBranch: 'main',
    };
    const outcome: Record<string, { code: number | null; stderr: string }> = {};

    await runFrames(
      home,
      workspacesRoot,
      [frame(sid, workspace, 1), frame(sid, workspace, 2, { ship: SHIP })],
      async (event) => {
        const cwd = event.cwd!;
        fs.writeFileSync(join(cwd, `turn-${event.runEpoch}.txt`), 'x\n');
        await workerGit(event, cwd, ['add', '-A']);
        expect((await workerGit(event, cwd, ['commit', '-m', `turn ${event.runEpoch}`])).code).toBe(
          0,
        );
        outcome[`shared-${event.runEpoch}`] = await workerGit(event, cwd, [
          'update-ref',
          'refs/heads/main',
          'HEAD',
        ]);
        outcome[`owner-${event.runEpoch}`] = await workerGit(event, ownerDir, [
          'commit',
          '--allow-empty',
          '-m',
          `owner edit ${event.runEpoch}`,
        ]);
      },
    );

    expect(outcome['shared-1']?.code).not.toBe(0);
    expect(outcome['shared-1']?.stderr).toContain('tell the owner the change is ready to merge');
    expect(outcome['owner-1']?.code).not.toBe(0);
    expect(outcome['shared-2']?.code).toBe(0);
    expect(outcome['owner-2']?.code).toBe(0);
    const ownerLog = await runGitOk(['log', '--format=%s', `${ownerHead}..main`], {
      cwd: ownerDir,
    });
    expect(ownerLog).toContain('owner edit 2');
    expect(ownerLog).not.toContain('owner edit 1');
  });

  test('worker instructions say once that merging happens only in the merge step', async () => {
    const tmpRoot = testTempDir('base-guard-note-');
    const home = join(tmpRoot, 'home');
    const workspacesRoot = join(tmpRoot, 'workspaces');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspacesRoot, { recursive: true });
    const { mirrorDir } = await seedBareMirror(tmpRoot);
    const sid = 'sess_guard_note_00001';
    const workspace = {
      repoKind: 'github',
      projectId: 'proj-guard-note',
      cloneUrl: mirrorDir,
      baseBranch: 'main',
    };
    const prompts: Record<number, string | undefined> = {};
    await runFrames(
      home,
      workspacesRoot,
      [frame(sid, workspace, 1), frame(sid, workspace, 2, { ship: SHIP })],
      async (event) => {
        prompts[event.runEpoch] = event.appendSystemPrompt;
      },
    );
    const mentions = (text: string | undefined) => (text?.match(/merge step/g) ?? []).length;
    expect(mentions(prompts[1])).toBe(1);
    expect(mentions(prompts[2])).toBe(0);
  });
});
