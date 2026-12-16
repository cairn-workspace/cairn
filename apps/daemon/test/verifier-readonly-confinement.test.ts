import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VERIFIER_DISALLOWED_TOOLS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { createOarHostTools } from '../src/cli.js';
import type { DaemonConfig } from '../src/config.js';
import { commitEnv, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { HelperCrewManager } from '../src/runtime/oar/helper-crew.js';
import { statePaths } from '../src/state.js';
import { WorkspaceManager } from '../src/workspace.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

stubOutInheritedGitConfig();

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeLogger(): DaemonLogger {
  const noop = () => {};
  return {
    raw: noop,
    prefixed: noop,
    supervisor: noop,
    machine: noop,
    step: noop,
    workspace: noop,
    recover: noop,
    wake: noop,
    mcp: noop,
    skills: noop,
    gate: noop,
    trust: noop,
  };
}

describe('Physical Read-Only Verifier Confinement (daemon + host tools + detached worktree)', () => {
  test('createOarHostTools mounts board_read and board_post, and strips helper spawn/merge tools for verifier role', () => {
    const home = testTempDir('cairn-verifier-tools-');
    roots.push(home);
    const paths = statePaths(home);
    const config: DaemonConfig = {
      serverUrl: 'http://127.0.0.1:8787',
      name: 'test-runner',
      home,
      workspacesDir: paths.workspacesDir,
      foreground: true,
      skillsDir: join(home, 'skills'),
      mcpConfigPath: join(home, 'mcp.json'),
      hookTimeoutMs: 5000,
    };
    const fakeHelperCrew = new HelperCrewManager({
      parentSessionId: 'parent_sess_1',
      parentCwd: home,
      worktreeRoot: home,
      createSubagents: () => ({
        spawn: async () => ({ kind: 'refused', code: 'disabled', reason: 'test' }),
        get: () => undefined,
        list: () => [],
        onReport: () => () => {},
        close: async () => {},
      }),
    });

    const workerTools = createOarHostTools(
      config,
      paths,
      {
        cwd: home,
        sessionId: 'sess_author_1',
        role: 'worker',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
      undefined,
      { helperCrew: fakeHelperCrew },
    );
    const workerNames = workerTools.map((t) => t.name);
    expect(workerNames).toContain('board_read');
    expect(workerNames).toContain('board_post');
    expect(workerNames).toContain('call_helper');
    expect(workerNames).toContain('merge_helper');

    const verifierTools = createOarHostTools(
      config,
      paths,
      {
        cwd: home,
        sessionId: 'sess_verifier_1',
        role: 'verifier',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
      undefined,
      { helperCrew: fakeHelperCrew },
    );
    const verifierNames = verifierTools.map((t) => t.name);
    expect(verifierNames).toContain('board_read');
    expect(verifierNames).toContain('board_post');
    expect(verifierNames).toContain('attach_file');
    expect(verifierNames).toContain('attachment');
    expect(verifierNames).not.toContain('call_helper');
    expect(verifierNames).not.toContain('merge_helper');
    expect(VERIFIER_DISALLOWED_TOOLS).toContain('Write');
    expect(VERIFIER_DISALLOWED_TOOLS).toContain('Edit');
  });

  test('WorkspaceManager prepareVerifier creates a detached checkout of author branch where git diff works and revertTrackedMutations neutralizes business-file edits without touching author branch', async () => {
    const root = testTempDir('cairn-verifier-wt-');
    roots.push(root);
    const localRepo = join(root, 'owner-repo');
    const workspacesRoot = join(root, 'workspaces');
    mkdirSync(localRepo, { recursive: true });
    mkdirSync(workspacesRoot, { recursive: true });

    await runGit(['init', '-b', 'main'], { cwd: localRepo });
    writeFileSync(join(localRepo, 'app.ts'), 'export const value = 1;\n');
    await runGit(['add', '-A'], { cwd: localRepo });
    await runGit(['commit', '-m', 'init'], { cwd: localRepo, env: commitEnv(IDENTITY) });

    const wm = new WorkspaceManager({ logger: fakeLogger() });
    const authorPrepared = await wm.prepare({
      projectId: 'proj_1',
      conversationId: 'author_sess_000000001',
      cloneUrl: localRepo,
      repoKind: 'local',
      workspacesRoot,
      credentials: null,
      baseBranch: 'main',
      branch: 'cairn/task-author_sess_000000001',
    });

    writeFileSync(join(authorPrepared.cwd, 'app.ts'), 'export const value = 2;\n');
    const authorCommitted = await wm.commitAll(authorPrepared.cwd, 'feat: update value', IDENTITY);
    expect(authorCommitted.committed).toBe(true);
    const authorHead = authorCommitted.head!;

    const verifierPrepared = await wm.prepareVerifier({
      projectId: 'proj_1',
      conversationId: 'verif_sess_0000000001',
      cloneUrl: localRepo,
      repoKind: 'local',
      workspacesRoot,
      credentials: null,
      baseBranch: 'main',
      sourceBranch: 'cairn/task-author_sess_000000001',
    });

    expect(verifierPrepared.readonly).toBe(true);
    expect(readFileSync(join(verifierPrepared.cwd, 'app.ts'), 'utf8')).toBe(
      'export const value = 2;\n',
    );
    expect(await wm.currentBranch(verifierPrepared.cwd)).toBeNull();
    expect(await wm.headCommit(verifierPrepared.cwd)).toBe(authorHead);

    const diffRes = await runGit(['diff', 'origin/main...HEAD'], { cwd: verifierPrepared.cwd });
    expect(diffRes.stdout).toContain('+export const value = 2;');

    writeFileSync(join(verifierPrepared.cwd, 'app.ts'), 'export const value = 999;\n');
    const reverted = await wm.revertTrackedMutations(verifierPrepared.cwd);
    expect(reverted).toEqual(['app.ts']);
    expect(readFileSync(join(verifierPrepared.cwd, 'app.ts'), 'utf8')).toBe(
      'export const value = 2;\n',
    );
    expect(await wm.headCommit(authorPrepared.cwd)).toBe(authorHead);

    writeFileSync(join(authorPrepared.cwd, 'app.ts'), 'export const value = 3;\n');
    const authorRound2 = await wm.commitAll(authorPrepared.cwd, 'fix: bounce round 2', IDENTITY);
    expect(authorRound2.committed).toBe(true);

    const verifierReused = await wm.prepareVerifier({
      projectId: 'proj_1',
      conversationId: 'verif_sess_0000000001',
      cloneUrl: localRepo,
      repoKind: 'local',
      workspacesRoot,
      credentials: null,
      baseBranch: 'main',
      sourceBranch: 'cairn/task-author_sess_000000001',
    });
    expect(verifierReused.reused).toBe(true);
    expect(verifierReused.readonly).toBe(true);
    expect(readFileSync(join(verifierReused.cwd, 'app.ts'), 'utf8')).toBe(
      'export const value = 3;\n',
    );
    expect(await wm.headCommit(verifierReused.cwd)).toBe(authorRound2.head);
  });
});
