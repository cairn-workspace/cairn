import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SpawnOptions } from '@botiverse/oar/agents';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createOarHostTools } from '../src/cli.js';
import type { DaemonConfig } from '../src/config.js';
import {
  HelperCrewManager,
  type HelperReportPayload,
  type HelperSendMode,
  type HelperSubagent,
  type HelperSubagentInfo,
  type HelperSubagentReport,
  type HelperSubagents,
} from '../src/runtime/oar/helper-crew.js';

const HELPER_HOST_TOOL_NAMES = [
  'list_helper_options',
  'call_helper',
  'send_helper',
  'answer_helper',
  'merge_helper',
  'stop_helper',
  'list_helpers',
] as const;

import { statePaths } from '../src/state.js';

function createFakeCrew() {
  const agents = new Map<string, HelperSubagent>();
  const infos = new Map<string, HelperSubagentInfo>();
  const handlers = new Set<(report: HelperSubagentReport) => void>();
  const spawned: SpawnOptions[] = [];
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

  test('detects sharedWrite when a shared-mode helper mutates the parent workspace', async () => {
    const repo = initTempGitRepo();
    tempDirs.push(repo);
    const fake = createFakeCrew();
    const reports: HelperReportPayload[] = [];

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

    // Simulate an unexpected write in shared workspace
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
    expect(manager.listHelpers()[0]?.sharedWrite).toBe(true);

    await manager.sendHelper('reviewer', 'follow up', 'steer');
    manager.markPendingQuestion('reviewer', 'Proceed?');
    expect(manager.listHelpers()[0]?.pendingQuestion).toBe('Proceed?');
    await manager.answerHelper('reviewer', 'Yes');
    expect(manager.listHelpers()[0]?.pendingQuestion).toBeUndefined();
    expect(fake.sends).toEqual([
      { id: 'reviewer', message: 'follow up', mode: 'steer' },
      { id: 'reviewer', message: 'Yes', mode: 'followup' },
    ]);

    const stopped = await manager.stopHelper('reviewer');
    expect(stopped.stopped).toBe(true);
    expect(manager.listHelpers()[0]?.state).toBe('stopped');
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
      mcpConfigPath: path.join(repo, 'mcp.json'),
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
});
