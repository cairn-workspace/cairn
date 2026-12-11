import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { commitEnv, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import type { OarWorkerRunInput } from '../src/runtime/oar/worker-adapter.js';
import { saveMachineJson, statePaths } from '../src/state.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

function fakeLogger(): DaemonLogger & { lines: string[] } {
  const lines: string[] = [];
  const push = (msg: string) => lines.push(msg);
  const prefixed = (prefix: string, msg: string) => push(`[${prefix}] ${msg}`);
  return {
    lines,
    raw: push,
    prefixed,
    supervisor: (m) => prefixed('supervisor', m),
    machine: (m) => prefixed('machine', m),
    step: (m) => prefixed('step', m),
    workspace: (m) => prefixed('workspace', m),
    recover: (m) => prefixed('recover', m),
    wake: (m) => prefixed('wake', m),
    mcp: (m) => prefixed('mcp', m),
    skills: (m) => prefixed('skills', m),
    gate: (m) => prefixed('gate', m),
    trust: (m) => prefixed('trust', m),
  };
}

let tmpRoot: string;
let home: string;
let workspacesRoot: string;
let localRepoDir: string;
let logger: ReturnType<typeof fakeLogger>;

async function seedLocalRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# local project\n');
  writeFileSync(join(dir, '.gitignore'), '.env\n');
  writeFileSync(join(dir, '.worktreeinclude'), '.env\n');
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'initial commit'], { cwd: dir, env: commitEnv(IDENTITY) });
  writeFileSync(join(dir, '.env'), 'API_MODE=local-worktree-test\n');
}

async function runFramesThroughRunner(
  frames: readonly Record<string, unknown>[],
  opts: { expectInvocations: number; expectFailedStatusCount?: number },
): Promise<{
  receivedEvents: OarWorkerRunInput[];
  statusBodies: Array<Record<string, unknown>>;
}> {
  const paths = statePaths(home, workspacesRoot);
  saveMachineJson(paths, {
    machineId: 'm-worktree-test',
    token: 'a'.repeat(64),
    teamId: 'team-1',
    serverUrl: 'http://127.0.0.1:1',
  });

  const receivedEvents: OarWorkerRunInput[] = [];
  const statusBodies: Array<Record<string, unknown>> = [];
  const ac = new AbortController();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  const maybeFinish = () => {
    if (closed) return;
    const failedCount = statusBodies.filter((b) => b.status === 'failed').length;
    const neededFailures = opts.expectFailedStatusCount ?? 0;
    if (receivedEvents.length >= opts.expectInvocations && failedCount >= neededFailures) {
      closed = true;
      setTimeout(() => {
        try {
          streamController?.close();
        } catch {}
        ac.abort();
      }, 20);
    }
  };

  const sseBody = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-wt-1' })}\n\n`),
      );
      for (const frame of frames) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
      }
      const fallback = setTimeout(() => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
          ac.abort();
        }
      }, 15_000);
      fallback.unref?.();
    },
  });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/machine/credential/')) {
      return new Response('not implemented', { status: 404 });
    }
    if (url.endsWith('/api/machine/presence')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes('/workspaces/reclaimable')) {
      return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
      statusBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      maybeFinish();
      return new Response(JSON.stringify({ session: { id: 'ok' } }), { status: 200 });
    }
    if (url.endsWith('/api/machine/stream')) {
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/api/machine/offline')) {
      return new Response(JSON.stringify({ applied: true }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const handle = await connectOarMachineRunner({
    machineTools: createMachineToolService({
      serverUrl: 'http://127.0.0.1:1',
      profilesRoot: join(home, 'browser-profiles'),
    }),
    config: {
      home,
      workspacesDir: workspacesRoot,
      serverUrl: 'http://127.0.0.1:1',
      name: 'wt-runner',
      foreground: true,
      skillsDir: join(home, 'skills'),
      mcpConfigPath: join(home, 'mcp.json'),
      hookTimeoutMs: 5_000,
    },
    paths,
    logger,
    signal: ac.signal,
    release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
    probeCapabilities: async () => ({}),
    fetchImpl,
    freeDiskMb: () => 50_000,
    worker: {
      initialBackoffMs: 10,
      maxBackoffMs: 20,
      runSession: async (event) => {
        receivedEvents.push(event);
        maybeFinish();
        return {
          status: 'completed',
          runtimeSessionId: `rt-${event.sessionId}`,
          unackedRecords: [],
        };
      },
    },
  });

  await handle.done.catch(() => {});
  await handle.dispose();
  return { receivedEvents, statusBodies };
}

beforeEach(async () => {
  stubOutInheritedGitConfig();
  tmpRoot = testTempDir('oar-worker-wt-');
  home = join(tmpRoot, 'home');
  workspacesRoot = join(home, 'workspaces');
  localRepoDir = join(tmpRoot, 'local-repo');
  mkdirSync(workspacesRoot, { recursive: true });
  logger = fakeLogger();
  await seedLocalRepo(localRepoDir);
});

describe('OAR worker runner worktree preparation', () => {
  test('creates distinct worktrees on cairn/task-<sessionId>, copies .worktreeinclude, leaves primary repo untouched, and reuses worktree on same sessionId', async () => {
    const headBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })).stdout.trim();
    const statusBefore = (await runGit(['status', '--porcelain'], { cwd: localRepoDir })).stdout;

    const sessionA = '01a0b880-1111-7000-8000-000000000001';
    const sessionB = '01a0b880-2222-7000-8000-000000000002';

    const { receivedEvents } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: sessionA,
          runtime: 'antigravity',
          prompt: 'Task A',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-local-1',
            localPath: localRepoDir,
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: 'cm-a-1',
        },
        {
          type: 'oar.worker',
          sessionId: sessionB,
          runtime: 'antigravity',
          prompt: 'Task B',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-local-1',
            localPath: localRepoDir,
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: 'cm-b-1',
        },
        {
          type: 'oar.worker',
          sessionId: sessionA,
          runtime: 'antigravity',
          prompt: 'Steer task A',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-local-1',
            localPath: localRepoDir,
            baseBranch: 'main',
          },
          runEpoch: 2,
          clientMessageId: 'cm-a-2',
        },
      ],
      { expectInvocations: 3 },
    );

    expect(receivedEvents).toHaveLength(3);
    const eventA1 = receivedEvents.find((e) => e.sessionId === sessionA && e.runEpoch === 1);
    const eventA2 = receivedEvents.find((e) => e.sessionId === sessionA && e.runEpoch === 2);
    const eventB1 = receivedEvents.find((e) => e.sessionId === sessionB && e.runEpoch === 1);
    expect(eventA1).toBeDefined();
    expect(eventA2).toBeDefined();
    expect(eventB1).toBeDefined();

    const cwdA = eventA1?.cwd;
    const cwdB = eventB1?.cwd;
    expect(typeof cwdA).toBe('string');
    expect(typeof cwdB).toBe('string');
    expect(cwdA).not.toBe(cwdB);
    expect(cwdA).not.toBe(localRepoDir);
    expect(cwdB).not.toBe(localRepoDir);
    expect(resolve(cwdA as string).startsWith(resolve(workspacesRoot))).toBe(true);
    expect(resolve(cwdB as string).startsWith(resolve(workspacesRoot))).toBe(true);

    // Same sessionId follow-up reuses the exact same worktree directory
    expect(eventA2?.cwd).toBe(cwdA);

    // Received events carry resolved cwd and no workspace field
    for (const ev of receivedEvents) {
      expect('workspace' in ev).toBe(false);
    }

    // Each worktree is checked out on cairn/task-<sessionId> and received .env from .worktreeinclude
    const branchA = (
      await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: cwdA as string })
    ).stdout.trim();
    const branchB = (
      await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: cwdB as string })
    ).stdout.trim();
    expect(branchA).toBe(`cairn/task-${sessionA}`);
    expect(branchB).toBe(`cairn/task-${sessionB}`);

    expect(readFileSync(join(cwdA as string, '.env'), 'utf8')).toBe(
      'API_MODE=local-worktree-test\n',
    );
    expect(readFileSync(join(cwdB as string, '.env'), 'utf8')).toBe(
      'API_MODE=local-worktree-test\n',
    );

    // Primary repo HEAD and git status are completely unchanged
    const headAfter = (await runGit(['rev-parse', 'HEAD'], { cwd: localRepoDir })).stdout.trim();
    const statusAfter = (await runGit(['status', '--porcelain'], { cwd: localRepoDir })).stdout;
    expect(headAfter).toBe(headBefore);
    expect(statusAfter).toBe(statusBefore);
  });

  test('creates per-session scratch directories and cannot be redirected by a wire-supplied cwd', async () => {
    const noRepoSession = '01a0b880-3333-7000-8000-000000000003';
    const explicitSession = '01a0b880-4444-7000-8000-000000000004';

    const { receivedEvents } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: noRepoSession,
          runtime: 'antigravity',
          prompt: 'No repo task',
          runEpoch: 1,
          clientMessageId: 'cm-norepo-1',
        },
        {
          type: 'oar.worker',
          sessionId: explicitSession,
          runtime: 'antigravity',
          prompt: 'Explicit cwd task',
          cwd: '/some/path',
          runEpoch: 1,
          clientMessageId: 'cm-explicit-1',
        },
      ],
      { expectInvocations: 2 },
    );

    const noRepoEvent = receivedEvents.find((e) => e.sessionId === noRepoSession);
    const explicitEvent = receivedEvents.find((e) => e.sessionId === explicitSession);

    const expectedSessionDir = join(workspacesRoot, noRepoSession);
    expect(noRepoEvent?.cwd).toBe(expectedSessionDir);
    expect(existsSync(expectedSessionDir)).toBe(true);
    expect('workspace' in (noRepoEvent ?? {})).toBe(false);

    const expectedExplicitDir = join(workspacesRoot, explicitSession);
    expect(explicitEvent?.cwd).toBe(expectedExplicitDir);
    expect(explicitEvent?.cwd).not.toBe('/some/path');
    expect(existsSync(expectedExplicitDir)).toBe(true);
    expect('workspace' in (explicitEvent ?? {})).toBe(false);
  });

  test('reports status failed and never invokes runSession when workspace.localPath does not exist', async () => {
    const missingSession = '01a0b880-5555-7000-8000-000000000005';
    const missingRepoPath = join(tmpRoot, 'does-not-exist-repo');

    const { receivedEvents, statusBodies } = await runFramesThroughRunner(
      [
        {
          type: 'oar.worker',
          sessionId: missingSession,
          runtime: 'antigravity',
          prompt: 'Missing local repo task',
          workspace: {
            repoKind: 'local',
            projectId: 'proj-missing',
            localPath: missingRepoPath,
            baseBranch: 'main',
          },
          runEpoch: 1,
          clientMessageId: 'cm-missing-1',
        },
      ],
      { expectInvocations: 0, expectFailedStatusCount: 1 },
    );

    expect(receivedEvents).toHaveLength(0);
    expect(statusBodies.some((b) => b.sessionId === missingSession && b.status === 'failed')).toBe(
      true,
    );
  });
});
