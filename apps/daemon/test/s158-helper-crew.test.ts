import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getRoleProfile, resolveRuntimeToolPolicy } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createOarHostTools } from '../src/cli.js';
import { defaultGitExec } from '../src/engine/oar/helper-crew/git-workspace.js';
import { SHARED_READONLY_HELPER_CONSTRAINT } from '../src/engine/oar/helper-crew/types.js';
import {
  HelperCrewManager,
  type HelperReportPayload,
  type HelperSendMode,
  type HelperSpawnOptions,
  type HelperSubagent,
  type HelperSubagentInfo,
  type HelperSubagentReport,
  type HelperSubagents,
} from '../src/engine/oar/helper-crew.js';
import type { DaemonConfig } from '../src/machine/config.js';

const HELPER_HOST_TOOL_NAMES = [
  'list_helper_options',
  'call_helper',
  'wait_helpers',
  'send_helper',
  'answer_helper',
  'merge_helper',
  'stop_helper',
  'list_helpers',
] as const;

import { statePaths } from '../src/machine/state.js';

function createFakeCrew() {
  const agents = new Map<string, HelperSubagent>();
  const infos = new Map<string, HelperSubagentInfo>();
  const handlers = new Set<(report: HelperSubagentReport) => void>();
  const spawned: HelperSpawnOptions[] = [];
  const sends: Array<{ id: string; message: string; mode: HelperSendMode | undefined }> = [];
  let seq = 0;

  const crew: HelperSubagents = {
    async spawn(options) {
      spawned.push(options);
      seq += 1;
      const id = options.name ?? `helper-${seq}`;
      const info: HelperSubagentInfo = {
        id,
        ...(options.name !== undefined ? { name: options.name } : {}),
        runtime: options.runtime,
        sessionId: `sess-${id}`,
        state: 'running',
        turns: 0,
      };
      infos.set(id, info);
      const agent: HelperSubagent = {
        id,
        ...(options.name !== undefined ? { name: options.name } : {}),
        runtime: options.runtime,
        info: () => infos.get(id) ?? info,
        send: async (message, mode) => {
          sends.push({ id, message, mode });
          return { kind: 'accepted', landed: 'prompted' };
        },
        interrupt: async () => ({ kind: 'accepted' }),
        close: async () => {
          const prev = infos.get(id);
          if (prev) infos.set(id, { ...prev, state: 'closed' });
        },
      };
      agents.set(id, agent);
      return { kind: 'spawned', agent };
    },
    get: (id) => agents.get(id),
    list: () => [...infos.values()],
    onReport(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close: async () => {
      for (const agent of agents.values()) await agent.close();
    },
  };

  return {
    crew,
    spawned,
    sends,
    emitReport(report: HelperSubagentReport) {
      for (const handler of handlers) handler(report);
    },
  };
}

function initTempGitRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cairn-s158-helper-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@cairn.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Cairn Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('s158 P2: HelperCrewManager and Worker HostTools', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects sharedWrite, restores exact pre-helper parent edits, deletes helper untracked edits, and passes read-only disallowedTools', async () => {
    const repo = initTempGitRepo();
    tempDirs.push(repo);
    const fake = createFakeCrew();
    const reports: HelperReportPayload[] = [];

    writeFileSync(path.join(repo, 'README.md'), 'parent-uncommitted-edit\n', 'utf8');
    writeFileSync(path.join(repo, 'parent-untracked.txt'), 'parent-untracked-content\n', 'utf8');

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: repo,
      createSubagents: () => fake.crew,
      onReport: (report) => {
        reports.push(report);
      },
    });

    const spawned = await manager.callHelper({
      runtime: 'codex',
      name: 'reviewer',
      task: 'Review README.md without editing',
      workspaceMode: 'shared',
    });
    expect(spawned.ok).toBe(true);
    expect(fake.spawned[0]?.task).toContain(SHARED_READONLY_HELPER_CONSTRAINT);
    expect(fake.spawned[0]?.disallowedTools).toEqual(
      resolveRuntimeToolPolicy(
        'claude',
        getRoleProfile('worker', { depth: 1, readOnly: true }),
        undefined,
        true,
        { readOnly: true },
      ).sessionDisallowedTools,
    );

    const agySpawned = await manager.callHelper({
      runtime: 'antigravity',
      name: 'agy-reviewer',
      task: 'Review on antigravity',
      workspaceMode: 'shared',
    });
    expect(agySpawned.ok).toBe(true);
    expect(fake.spawned[1]?.task).toContain(SHARED_READONLY_HELPER_CONSTRAINT);
    expect(fake.spawned[1]?.disallowedTools).toBeUndefined();

    writeFileSync(path.join(repo, 'README.md'), 'helper-overwrote-parent\n', 'utf8');
    writeFileSync(path.join(repo, 'parent-untracked.txt'), 'helper-corrupted-untracked\n', 'utf8');
    writeFileSync(path.join(repo, 'sneaky.txt'), 'mutated\n', 'utf8');

    fake.emitReport({
      id: 'reviewer',
      name: 'reviewer',
      runtime: 'codex',
      sessionId: 'sess-reviewer',
      turn: 1,
      outcome: { kind: 'completed' },
      text: 'Done reviewing',
      endedAt: Date.now(),
    });
    await manager.flushReports();

    expect(reports).toHaveLength(1);
    expect(reports[0]?.sharedWrite).toBe(true);
    expect(manager.listHelpers().find((h) => h.id === 'reviewer')?.sharedWrite).toBe(true);

    expect(readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('parent-uncommitted-edit\n');
    expect(readFileSync(path.join(repo, 'parent-untracked.txt'), 'utf8')).toBe(
      'parent-untracked-content\n',
    );
    expect(() => readFileSync(path.join(repo, 'sneaky.txt'), 'utf8')).toThrow();

    await manager.sendHelper('reviewer', 'follow up', 'steer');
    manager.markPendingQuestion('reviewer', 'Proceed?');
    expect(manager.listHelpers().find((h) => h.id === 'reviewer')?.pendingQuestion).toBe(
      'Proceed?',
    );
    await manager.answerHelper('reviewer', 'Yes');
    expect(manager.listHelpers().find((h) => h.id === 'reviewer')?.pendingQuestion).toBeUndefined();
    expect(fake.sends).toEqual([
      { id: 'reviewer', message: 'follow up', mode: 'steer' },
      { id: 'reviewer', message: 'Yes', mode: 'followup' },
    ]);

    const stopped = await manager.stopHelper('reviewer');
    expect(stopped.stopped).toBe(true);
    expect(manager.listHelpers().find((h) => h.id === 'reviewer')?.state).toBe('stopped');
    await manager.closeAll();
  });

  test('wait_helpers waits synchronously for helpers and returns text, outcome, sharedWrite, branch, headSha, diffstat', async () => {
    const repo = initTempGitRepo();
    const wtRoot = mkdtempSync(path.join(tmpdir(), 'cairn-s158-wait-wt-'));
    tempDirs.push(repo, wtRoot);
    const fake = createFakeCrew();

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-wait',
      parentCwd: repo,
      worktreeRoot: wtRoot,
      createSubagents: () => fake.crew,
    });

    const spawned = await manager.callHelper({
      runtime: 'codex',
      name: 'wt-helper',
      task: 'Commit helper work',
      workspaceMode: 'worktree',
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const helperCwd = fake.spawned[0]!.cwd!;
    writeFileSync(path.join(helperCwd, 'delta.txt'), 'helper delta\n', 'utf8');
    execFileSync('git', ['add', 'delta.txt'], { cwd: helperCwd, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'helper delta'], { cwd: helperCwd, stdio: 'ignore' });

    const paths = statePaths(repo, path.join(repo, 'workspaces'));
    const config: DaemonConfig = {
      serverUrl: 'http://127.0.0.1:8787',
      name: 'helper-wait-test',
      home: repo,
      workspacesDir: paths.workspacesDir,
      foreground: true,
      skillsDir: path.join(repo, 'skills'),
      hookTimeoutMs: 1000,
    };
    const tools = createOarHostTools(
      config,
      paths,
      {
        cwd: repo,
        sessionId: 'worker-wait',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: vi.fn(),
      },
      undefined,
      { helperCrew: manager },
    );
    const waitTool = tools.find((t) => t.name === 'wait_helpers')!;
    expect(waitTool).toBeDefined();

    setTimeout(() => {
      fake.emitReport({
        id: spawned.helperId,
        name: 'wt-helper',
        runtime: 'codex',
        sessionId: 'sess-wt-helper',
        turn: 1,
        outcome: { kind: 'completed' },
        text: 'Committed delta.txt',
        endedAt: Date.now(),
      });
    }, 25);

    const result = (await waitTool.invoke({
      helperIds: [spawned.helperId],
      timeoutMs: 2000,
    })) as {
      ok: boolean;
      timedOut: boolean;
      pendingHelperIds: string[];
      reports: Array<{
        helperId: string;
        text: string;
        outcome: unknown;
        sharedWrite: boolean;
        branch: string;
        headSha: string;
        diffstat: string;
      }>;
    };

    expect(result.ok).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.pendingHelperIds).toEqual([]);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]).toMatchObject({
      helperId: spawned.helperId,
      text: 'Committed delta.txt',
      outcome: { kind: 'completed' },
      sharedWrite: false,
      branch: spawned.branch,
    });
    expect(result.reports[0]?.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.reports[0]?.diffstat).toContain('delta.txt');

    await manager.closeAll();
  });

  test('defaults omitted workspaceMode to isolated git worktree and exposes default in call_helper schema', async () => {
    const repo = initTempGitRepo();
    const wtRoot = mkdtempSync(path.join(tmpdir(), 'cairn-s158-default-wt-'));
    tempDirs.push(repo, wtRoot);
    const fake = createFakeCrew();

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-default-wt',
      parentCwd: repo,
      worktreeRoot: wtRoot,
      createSubagents: () => fake.crew,
    });

    const paths = statePaths(repo, path.join(repo, 'workspaces'));
    const config: DaemonConfig = {
      serverUrl: 'http://127.0.0.1:8787',
      name: 'helper-default-wt-test',
      home: repo,
      workspacesDir: paths.workspacesDir,
      foreground: true,
      skillsDir: path.join(repo, 'skills'),
      hookTimeoutMs: 1000,
    };
    const tools = createOarHostTools(
      config,
      paths,
      {
        cwd: repo,
        sessionId: 'worker-default-wt',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: vi.fn(),
      },
      undefined,
      { helperCrew: manager },
    );
    const callTool = tools.find((t) => t.name === 'call_helper')!;
    const workspaceModeSchema = (
      callTool.inputSchema.properties as Record<string, Record<string, unknown>>
    ).workspaceMode;
    expect(workspaceModeSchema?.default).toBe('worktree');

    const spawned = (await callTool.invoke({
      runtime: 'codex',
      name: 'default-wt',
      task: 'Make an isolated edit',
    })) as { ok: boolean; workspaceMode: string; branch?: string };
    expect(spawned.ok).toBe(true);
    expect(spawned.workspaceMode).toBe('worktree');
    expect(spawned.branch).toBeDefined();
    expect(fake.spawned[0]?.cwd).not.toBe(repo);
    expect(fake.spawned[0]?.disallowedTools).toEqual(
      resolveRuntimeToolPolicy('claude', getRoleProfile('worker', { depth: 1 }), undefined, true)
        .sessionDisallowedTools,
    );

    await manager.closeAll();
  });

  test('creates an isolated git worktree for worktree-mode helpers and merges cleanly into parent', async () => {
    const repo = initTempGitRepo();
    const wtRoot = mkdtempSync(path.join(tmpdir(), 'cairn-s158-wt-'));
    tempDirs.push(repo, wtRoot);
    const fake = createFakeCrew();

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-2',
      parentCwd: repo,
      worktreeRoot: wtRoot,
      createSubagents: () => fake.crew,
    });

    const spawned = await manager.callHelper({
      runtime: 'codex',
      name: 'editor',
      task: 'Add feature.txt',
      workspaceMode: 'worktree',
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    expect(spawned.branch).toMatch(/^cairn\/helper\/editor-/);

    const helperCwd = fake.spawned[0]?.cwd;
    expect(helperCwd).toBeDefined();
    if (!helperCwd) return;

    writeFileSync(path.join(helperCwd, 'feature.txt'), 'from helper\n', 'utf8');
    execFileSync('git', ['add', 'feature.txt'], { cwd: helperCwd, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add feature'], { cwd: helperCwd, stdio: 'ignore' });

    const merged = await manager.mergeHelper(spawned.helperId, true);
    expect(merged.ok).toBe(true);
    expect(merged.merged).toBe(true);
    expect(merged.cleanedUp).toBe(true);
    expect(readFileSync(path.join(repo, 'feature.txt'), 'utf8')).toBe('from helper\n');

    await manager.closeAll();
  });

  test('createOarHostTools exposes all 7 helper tools only when helperCrew is provided (depth-1)', () => {
    const repo = initTempGitRepo();
    tempDirs.push(repo);
    const fake = createFakeCrew();
    const manager = new HelperCrewManager({
      parentSessionId: 'worker-3',
      parentCwd: repo,
      createSubagents: () => fake.crew,
    });

    const paths = statePaths(repo, path.join(repo, 'workspaces'));
    const config: DaemonConfig = {
      serverUrl: 'http://127.0.0.1:8787',
      name: 'helper-crew-test',
      home: repo,
      workspacesDir: paths.workspacesDir,
      foreground: true,
      skillsDir: path.join(repo, 'skills'),
      hookTimeoutMs: 1000,
    };
    const worker = {
      cwd: repo,
      sessionId: 'worker-3',
      runEpoch: () => 1,
      isClosed: () => false,
      onSessionClosed: vi.fn(),
    };

    const workerTools = createOarHostTools(config, paths, worker, undefined, {
      helperCrew: manager,
    });
    const workerToolNames = workerTools.map((t) => t.name);
    for (const name of HELPER_HOST_TOOL_NAMES) {
      expect(workerToolNames).toContain(name);
    }

    const helperTools = createOarHostTools(config, paths, worker);
    const helperToolNames = helperTools.map((t) => t.name);
    for (const name of HELPER_HOST_TOOL_NAMES) {
      expect(helperToolNames).not.toContain(name);
    }
  });

  test('blocks symlink escape on dirty files and intermediate dirs, and recovers from file-turned-directory EISDIR without hanging', async () => {
    const repo = initTempGitRepo();
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'cairn-s158-outside-'));
    tempDirs.push(repo, outsideDir);

    const outsideSecret = path.join(outsideDir, 'secret.txt');
    const outsideDirTarget = path.join(outsideDir, 'nested');
    mkdirSync(outsideDirTarget, { recursive: true });
    writeFileSync(outsideSecret, 'OUTSIDE_ORIGINAL\n', 'utf8');
    writeFileSync(path.join(outsideDirTarget, 'child.txt'), 'OUTSIDE_CHILD\n', 'utf8');

    mkdirSync(path.join(repo, 'sub'), { recursive: true });
    writeFileSync(path.join(repo, 'sub', 'dirty.txt'), 'parent-dirty\n', 'utf8');
    writeFileSync(path.join(repo, 'eisdir.txt'), 'original-file-content\n', 'utf8');

    const fake = createFakeCrew();
    const manager = new HelperCrewManager({
      parentSessionId: 'worker-sec',
      parentCwd: repo,
      createSubagents: () => fake.crew,
    });

    const spawned = await manager.callHelper({
      runtime: 'codex',
      name: 'sneaky-sec',
      task: 'Try symlink and EISDIR mutations',
      workspaceMode: 'shared',
    });
    expect(spawned.ok).toBe(true);

    rmSync(path.join(repo, 'sub'), { recursive: true, force: true });
    symlinkSync(outsideDirTarget, path.join(repo, 'sub'));
    rmSync(path.join(repo, 'eisdir.txt'), { force: true });
    mkdirSync(path.join(repo, 'eisdir.txt'), { recursive: true });
    writeFileSync(path.join(repo, 'eisdir.txt', 'nested.txt'), 'dir-payload\n', 'utf8');
    symlinkSync(outsideSecret, path.join(repo, 'escape-file.txt'));

    fake.emitReport({
      id: 'sneaky-sec',
      name: 'sneaky-sec',
      runtime: 'codex',
      sessionId: 'sess-sneaky-sec',
      turn: 1,
      outcome: { kind: 'completed' },
      text: 'Done',
      endedAt: Date.now(),
    });

    const waitRes = await manager.waitHelpers(['sneaky-sec'], 2000);
    expect(waitRes.timedOut).toBe(false);
    expect(waitRes.reports[0]?.sharedWrite).toBe(true);
    expect(readFileSync(outsideSecret, 'utf8')).toBe('OUTSIDE_ORIGINAL\n');
    expect(readFileSync(path.join(outsideDirTarget, 'child.txt'), 'utf8')).toBe('OUTSIDE_CHILD\n');
    expect(lstatSync(path.join(repo, 'sub')).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(repo, 'sub', 'dirty.txt'), 'utf8')).toBe('parent-dirty\n');
    expect(readFileSync(path.join(repo, 'eisdir.txt'), 'utf8')).toBe('original-file-content\n');
    expect(() => lstatSync(path.join(repo, 'escape-file.txt'))).toThrow();
    await manager.closeAll();
  });

  test('never ascends to ancestor .git when parentCwd is a non-git directory nested inside an outer git repo', async () => {
    const outerRepo = initTempGitRepo();
    tempDirs.push(outerRepo);
    writeFileSync(path.join(outerRepo, 'README.md'), 'outer-dirty-edit\n', 'utf8');
    writeFileSync(path.join(outerRepo, 'extra.txt'), 'outer-extra\n', 'utf8');
    execFileSync('git', ['add', 'extra.txt'], { cwd: outerRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'outer second commit'], {
      cwd: outerRepo,
      stdio: 'ignore',
    });
    const outerHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: outerRepo,
      encoding: 'utf8',
    }).trim();

    const scratchParent = path.join(outerRepo, '.cairn', 'workspaces', 'sess-nongit');
    mkdirSync(scratchParent, { recursive: true });
    writeFileSync(path.join(scratchParent, 'notes.txt'), 'scratch-original\n', 'utf8');

    const fake = createFakeCrew();
    const manager = new HelperCrewManager({
      parentSessionId: 'worker-nongit',
      parentCwd: scratchParent,
      createSubagents: () => fake.crew,
    });

    const wtAttempt = await manager.callHelper({
      runtime: 'codex',
      name: 'wt-should-fail',
      task: 'Create worktree on non-git dir',
      workspaceMode: 'worktree',
    });
    expect(wtAttempt.ok).toBe(false);

    const sharedAttempt = await manager.callHelper({
      runtime: 'codex',
      name: 'shared-nongit',
      task: 'Inspect scratch workspace',
      workspaceMode: 'shared',
    });
    expect(sharedAttempt.ok).toBe(true);

    writeFileSync(path.join(scratchParent, 'notes.txt'), 'helper-clobbered\n', 'utf8');
    writeFileSync(path.join(scratchParent, 'injected.txt'), 'bad\n', 'utf8');

    fake.emitReport({
      id: 'shared-nongit',
      name: 'shared-nongit',
      runtime: 'codex',
      sessionId: 'sess-shared-nongit',
      turn: 1,
      outcome: { kind: 'completed' },
      text: 'Checked',
      endedAt: Date.now(),
    });

    const waitRes = await manager.waitHelpers(['shared-nongit'], 2000);
    expect(waitRes.timedOut).toBe(false);
    expect(waitRes.reports[0]?.sharedWrite).toBe(true);
    expect(readFileSync(path.join(scratchParent, 'notes.txt'), 'utf8')).toBe('scratch-original\n');
    expect(() => lstatSync(path.join(scratchParent, 'injected.txt'))).toThrow();
    expect(readFileSync(path.join(outerRepo, 'README.md'), 'utf8')).toBe('outer-dirty-edit\n');
    expect(
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: outerRepo, encoding: 'utf8' }).trim(),
    ).toBe(outerHeadBefore);
    await manager.closeAll();
  });

  test('handles rejected send/answer, closed-without-report wait, early report during spawn, and concurrent shared helpers', async () => {
    const repo = initTempGitRepo();
    tempDirs.push(repo);
    writeFileSync(path.join(repo, 'README.md'), 'clean-baseline\n', 'utf8');

    const agents = new Map<string, HelperSubagent>();
    const infos = new Map<string, HelperSubagentInfo>();
    const handlers = new Set<(report: HelperSubagentReport) => void>();
    let rejectNextSend = false;
    let throwNextSend = false;
    let emitEarlyOnSpawnName: string | null = null;
    let seq = 0;

    const crew: HelperSubagents = {
      async spawn(options) {
        seq += 1;
        const id = options.name ?? `h-${seq}`;
        const info: HelperSubagentInfo = {
          id,
          ...(options.name !== undefined ? { name: options.name } : {}),
          runtime: options.runtime,
          sessionId: `sess-${id}`,
          state: 'running',
          turns: 0,
        };
        infos.set(id, info);
        const agent: HelperSubagent = {
          id,
          ...(options.name !== undefined ? { name: options.name } : {}),
          runtime: options.runtime,
          info: () => infos.get(id) ?? info,
          send: async () => {
            if (throwNextSend) {
              throwNextSend = false;
              throw new Error('transport_send_boom');
            }
            if (rejectNextSend) {
              rejectNextSend = false;
              return { kind: 'rejected', code: 'running_limit', reason: 'limit reached' };
            }
            return { kind: 'accepted', landed: 'prompted' };
          },
          interrupt: async () => ({ kind: 'accepted' }),
          close: async () => {
            const prev = infos.get(id);
            if (prev) infos.set(id, { ...prev, state: 'closed' });
          },
        };
        agents.set(id, agent);
        if (emitEarlyOnSpawnName === id) {
          emitEarlyOnSpawnName = null;
          for (const h of handlers) {
            h({
              id,
              name: id,
              runtime: options.runtime,
              sessionId: `sess-${id}`,
              turn: 1,
              outcome: { kind: 'completed' },
              text: 'early-bird',
              endedAt: Date.now(),
            });
          }
          await Promise.resolve();
        }
        return { kind: 'spawned', agent };
      },
      get: (id) => agents.get(id),
      list: () => [...infos.values()],
      onReport(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      close: async () => {
        for (const a of agents.values()) await a.close();
      },
    };

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-races',
      parentCwd: repo,
      createSubagents: () => crew,
    });

    emitEarlyOnSpawnName = 'early-h';
    const earlySpawn = await manager.callHelper({
      runtime: 'codex',
      name: 'early-h',
      task: 'Fast task',
      workspaceMode: 'shared',
    });
    expect(earlySpawn.ok).toBe(true);
    const earlyWait = await manager.waitHelpers(['early-h'], 1000);
    expect(earlyWait.timedOut).toBe(false);
    expect(earlyWait.reports[0]?.text).toBe('early-bird');

    rejectNextSend = true;
    const rejectedSend = await manager.sendHelper('early-h', 'more');
    expect(rejectedSend.ok).toBe(false);
    const afterRejectedWait = await manager.waitHelpers(['early-h'], 200);
    expect(afterRejectedWait.timedOut).toBe(false);

    manager.markPendingQuestion('early-h', 'Confirm?');
    throwNextSend = true;
    await expect(manager.answerHelper('early-h', 'Yes')).rejects.toThrow('transport_send_boom');
    expect(manager.listHelpers().find((h) => h.id === 'early-h')?.pendingQuestion).toBe('Confirm?');
    const afterThrowWait = await manager.waitHelpers(['early-h'], 200);
    expect(afterThrowWait.timedOut).toBe(false);

    await manager.callHelper({
      runtime: 'codex',
      name: 'silent-close',
      task: 'Crash before running',
      workspaceMode: 'shared',
    });
    infos.set('silent-close', {
      id: 'silent-close',
      name: 'silent-close',
      runtime: 'codex',
      sessionId: 'sess-silent-close',
      state: 'closed',
      turns: 0,
    });
    const closedWait = await manager.waitHelpers(['silent-close'], 1000);
    expect(closedWait.timedOut).toBe(false);
    expect(closedWait.pendingHelperIds).toEqual([]);

    const [s1, s2] = await Promise.all([
      manager.callHelper({ runtime: 'codex', name: 'conc-1', task: 'R1', workspaceMode: 'shared' }),
      manager.callHelper({ runtime: 'codex', name: 'conc-2', task: 'R2', workspaceMode: 'shared' }),
    ]);
    expect(s1.ok && s2.ok).toBe(true);
    writeFileSync(path.join(repo, 'conc-dirty.txt'), 'temp\n', 'utf8');
    for (const h of handlers) {
      h({
        id: 'conc-1',
        name: 'conc-1',
        runtime: 'codex',
        sessionId: 'sess-conc-1',
        turn: 1,
        outcome: { kind: 'completed' },
        text: 'done-1',
        endedAt: Date.now(),
      });
    }
    await manager.flushReports();
    for (const h of handlers) {
      h({
        id: 'conc-2',
        name: 'conc-2',
        runtime: 'codex',
        sessionId: 'sess-conc-2',
        turn: 1,
        outcome: { kind: 'completed' },
        text: 'done-2',
        endedAt: Date.now(),
      });
    }
    const concWait = await manager.waitHelpers(['conc-1', 'conc-2'], 1000);
    expect(concWait.timedOut).toBe(false);
    expect(() => lstatSync(path.join(repo, 'conc-dirty.txt'))).toThrow();
    expect(readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('clean-baseline\n');
    await manager.closeAll();
  });

  test('settles helper turn and wakes waitHelpers even if snapshotGitState throws during handleSubagentReport', async () => {
    const repo = initTempGitRepo();
    tempDirs.push(repo);
    const fake = createFakeCrew();
    const errors: unknown[] = [];
    let revParseCount = 0;

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-finally',
      parentCwd: repo,
      createSubagents: () => fake.crew,
      onError: (err) => errors.push(err),
      gitExec: async (args, cwd) => {
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
          revParseCount += 1;
          if (revParseCount >= 2) {
            throw new Error('git_exec_boom');
          }
        }
        return defaultGitExec(args, cwd);
      },
    });

    const spawned = await manager.callHelper({
      runtime: 'codex',
      name: 'finally-h',
      task: 'Inspect repo',
      workspaceMode: 'shared',
    });
    expect(spawned.ok).toBe(true);

    fake.emitReport({
      id: 'finally-h',
      name: 'finally-h',
      runtime: 'codex',
      sessionId: 'sess-finally-h',
      turn: 1,
      outcome: { kind: 'completed' },
      text: 'Settled despite snapshot throw',
      endedAt: Date.now(),
    });

    const waitRes = await manager.waitHelpers(['finally-h'], 1000);
    expect(waitRes.timedOut).toBe(false);
    expect(waitRes.pendingHelperIds).toEqual([]);
    expect(waitRes.reports[0]).toMatchObject({
      helperId: 'finally-h',
      state: 'idle',
      turn: 1,
      text: 'Settled despite snapshot throw',
    });
    expect(errors.length).toBeGreaterThanOrEqual(1);
    await manager.closeAll();
  });
});
