import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commitEnv, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import { saveMachineJson, statePaths } from '../src/state.js';
import { WorkspaceManager } from '../src/workspace.js';
import { WorkspaceDiskGuard } from '../src/workspace-disk.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

function oarSessionResponse(sessionId: string, status: 'active' | 'failed') {
  return {
    session: {
      id: sessionId,
      teamId: 'team-1',
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: null,
      machineId: 'm-disk-test',
      status,
      runEpoch: 1,
      nextGlobalSeq: 2,
      epochCursors: {},
      checkpointEveryRecords: 100,
      disposeAfterIdleMs: null,
      createdAt: 1,
      updatedAt: 2,
      closedAt: status === 'failed' ? 2 : null,
    },
  };
}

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

const CONV_CLEAN_OLD = '01a0b86f-04f9-72a8-bba4-75c5cfd6598f';
const CONV_DIRTY = '01a0b870-1111-7222-8888-75c5cfd6598f';
const CONV_UNPUSHED = '01a0b871-2222-7333-9999-75c5cfd6598f';

let tmpRoot: string;
let originDir: string;
let seedDir: string;
let workspacesRoot: string;
let logger: ReturnType<typeof fakeLogger>;
let ws: WorkspaceManager;

async function seedOrigin(): Promise<void> {
  await runGit(['init', '--bare', originDir]);
  await runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: originDir });
  await runGit(['clone', originDir, seedDir]);
  writeFileSync(join(seedDir, 'README.md'), '# seed\n');
  await runGit(['checkout', '-B', 'main'], { cwd: seedDir });
  await runGit(['add', '-A'], { cwd: seedDir });
  await runGit(['commit', '-m', 'seed'], { cwd: seedDir, env: commitEnv(IDENTITY) });
  await runGit(['push', 'origin', 'main'], { cwd: seedDir });
}

beforeEach(async () => {
  stubOutInheritedGitConfig();
  tmpRoot = testTempDir('oar-ws-reclaim-');
  originDir = join(tmpRoot, 'origin.git');
  seedDir = join(tmpRoot, 'seed');
  workspacesRoot = join(tmpRoot, 'home', 'workspaces');
  mkdirSync(workspacesRoot, { recursive: true });
  logger = fakeLogger();
  ws = new WorkspaceManager({ logger });
  await seedOrigin();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('W29-B: OAR WorkspaceDiskGuard & reclaimFinished integration', () => {
  test('reclaims clean finished worktrees when below disk floor, skipping dirty and unpushed worktrees', async () => {
    await ws.prepare({
      projectId: 'proj-1',
      conversationId: CONV_CLEAN_OLD,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    await ws.prepare({
      projectId: 'proj-1',
      conversationId: CONV_DIRTY,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    const dirtyDir = join(workspacesRoot, CONV_DIRTY);
    writeFileSync(join(dirtyDir, 'dirty.txt'), 'uncommitted');

    await ws.prepare({
      projectId: 'proj-1',
      conversationId: CONV_UNPUSHED,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    const unpushedDir = join(workspacesRoot, CONV_UNPUSHED);
    writeFileSync(join(unpushedDir, 'local.txt'), 'unpushed');
    await runGit(['add', '-A'], { cwd: unpushedDir });
    await runGit(['commit', '-m', 'local commit'], {
      cwd: unpushedDir,
      env: commitEnv(IDENTITY),
    });

    let freeMb = 100;
    const guard = new WorkspaceDiskGuard({
      floorMb: 1024,
      measure: () => ({ freeMb }),
      reclaim: async () => {
        const removed = await ws.reclaimFinished({
          workspacesRoot,
          conversationIds: [CONV_CLEAN_OLD, CONV_DIRTY, CONV_UNPUSHED],
          activeConversationIds: [],
        });
        if (removed.length > 0) freeMb = 2048;
        return removed.length;
      },
    });

    const state = await guard.check();
    expect(state.reclaimed).toBe(1);
    expect(state.blocked).toBe(false);
    expect(existsSync(join(workspacesRoot, CONV_CLEAN_OLD))).toBe(false);
    expect(existsSync(join(workspacesRoot, CONV_DIRTY))).toBe(true);
    expect(existsSync(join(workspacesRoot, CONV_UNPUSHED))).toBe(true);
  });

  test('runner refuses new worker session and reports workspaceDisk.blocked on presence when disk stays below floor', async () => {
    const home = join(tmpRoot, 'home');
    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-disk-test',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    const presenceBodies: Array<Record<string, unknown>> = [];
    const statusBodies: Array<Record<string, unknown>> = [];
    const appendBodies: Array<Record<string, unknown>> = [];
    let workerInvoked = false;
    const ac = new AbortController();

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-1' })}\n\n`),
        );
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({
              type: 'oar.worker',
              sessionId: CONV_CLEAN_OLD,
              runtime: 'antigravity',
              prompt: 'hello',
              cwd: '/tmp',
              runEpoch: 1,
              clientMessageId: 'cm-disk-1',
            })}\n\n`,
          ),
        );
        setTimeout(() => {
          controller.close();
          ac.abort();
        }, 500);
      },
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.endsWith('/api/machine/presence')) {
        presenceBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/workspaces/reclaimable')) {
        return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> & {
          records?: unknown[];
        };
        appendBodies.push(body);
        return new Response(
          JSON.stringify({
            sessionId: CONV_CLEAN_OLD,
            runEpoch: 1,
            accepted: body.records?.length ?? 0,
            duplicates: 0,
            lastGlobalSeq: body.records?.length ?? 0,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
        statusBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        setTimeout(() => ac.abort(), 20);
        return new Response(JSON.stringify(oarSessionResponse(CONV_CLEAN_OLD, 'failed')), {
          status: 200,
        });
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
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 'disk-runner',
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
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      diskFloorMb: 10_000,
      measureDisk: () => ({ freeMb: 256 }),
      worker: {
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        runSession: async () => {
          workerInvoked = true;
          return { status: 'completed', runtimeSessionId: 'r1', unackedRecords: [] };
        },
      },
    });

    await handle.done.catch(() => {});
    await handle.dispose();

    expect(workerInvoked).toBe(false);
    expect(statusBodies.some((b) => b.status === 'failed')).toBe(true);
    expect(appendBodies).toEqual([
      {
        sessionId: CONV_CLEAN_OLD,
        runEpoch: 1,
        records: [
          expect.objectContaining({
            kind: 'error',
            payload: expect.objectContaining({
              event: 'runner_refused',
              outcome: 'failed',
              reason: 'workspace disk 256 MB is below floor 10000 MB',
              message: 'workspace disk 256 MB is below floor 10000 MB',
            }),
          }),
        ],
      },
    ]);
    expect(
      presenceBodies.some(
        (b) =>
          (b.capabilities as { workspaceDisk?: { blocked?: boolean; freeMb?: number } })
            ?.workspaceDisk?.blocked === true,
      ),
    ).toBe(true);
  });

  test('reclaimFinished handles detached HEADs, untracked files, unpushed detached commits, and already-deleted directories without throwing', async () => {
    const convDetachedClean = '01a0b872-3333-7444-8888-75c5cfd6598f';
    const convDetachedUnpushed = '01a0b873-4444-7555-8888-75c5cfd6598f';
    const convUntrackedNested = '01a0b874-5555-7666-8888-75c5cfd6598f';
    const convAlreadyDeleted = '01a0b875-6666-7777-8888-75c5cfd6598f';

    // 1. Clean detached HEAD -> reclaimed
    await ws.prepare({
      projectId: 'proj-1',
      conversationId: convDetachedClean,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    const detachedCleanDir = join(workspacesRoot, convDetachedClean);
    await runGit(['checkout', '--detach', 'HEAD'], { cwd: detachedCleanDir });

    // 2. Detached HEAD with unpushed commit -> kept
    await ws.prepare({
      projectId: 'proj-1',
      conversationId: convDetachedUnpushed,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    const detachedUnpushedDir = join(workspacesRoot, convDetachedUnpushed);
    await runGit(['checkout', '--detach', 'HEAD'], { cwd: detachedUnpushedDir });
    writeFileSync(join(detachedUnpushedDir, 'detached.txt'), 'local detached commit');
    await runGit(['add', '-A'], { cwd: detachedUnpushedDir });
    await runGit(['commit', '-m', 'detached commit'], {
      cwd: detachedUnpushedDir,
      env: commitEnv(IDENTITY),
    });

    // 3. Untracked file in nested subdirectory -> kept
    await ws.prepare({
      projectId: 'proj-1',
      conversationId: convUntrackedNested,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    const nestedDir = join(workspacesRoot, convUntrackedNested, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, 'scratch.tmp'), 'untracked');

    // 4. Already-deleted directory (deleted externally after prepare) -> no throw
    await ws.prepare({
      projectId: 'proj-1',
      conversationId: convAlreadyDeleted,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    rmSync(join(workspacesRoot, convAlreadyDeleted), { recursive: true, force: true });

    const removed = await ws.reclaimFinished({
      workspacesRoot,
      conversationIds: [
        convDetachedClean,
        convDetachedUnpushed,
        convUntrackedNested,
        convAlreadyDeleted,
      ],
      activeConversationIds: [],
    });

    expect(removed).toEqual([convDetachedClean]);
    expect(existsSync(detachedCleanDir)).toBe(false);
    expect(existsSync(detachedUnpushedDir)).toBe(true);
    expect(existsSync(join(workspacesRoot, convUntrackedNested))).toBe(true);

    // WorkspaceDiskGuard also survives a throwing reclaim callback without throwing
    const guard = new WorkspaceDiskGuard({
      floorMb: 1024,
      measure: () => ({ freeMb: 100 }),
      reclaim: async () => {
        throw new Error('simulated disk guard reclaim failure');
      },
    });
    const state = await guard.check();
    expect(state).toEqual({ freeMb: 100, floorMb: 1024, blocked: true, reclaimed: 0 });
  });

  test('presence timer sweeps expired unpushed orphan worktrees once and respects the 15-minute cooldown on subsequent ticks', async () => {
    const home = join(tmpRoot, 'home');
    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-disk-test',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    await ws.prepare({
      projectId: 'proj-1',
      conversationId: CONV_UNPUSHED,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });
    const unpushedDir = join(workspacesRoot, CONV_UNPUSHED);
    const expiredAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const expiredIso = expiredAt.toISOString();
    writeFileSync(join(unpushedDir, 'expired-local.txt'), 'expired unpushed');
    await runGit(['add', '-A'], { cwd: unpushedDir });
    await runGit(['commit', '-m', 'expired unpushed commit'], {
      cwd: unpushedDir,
      env: {
        ...commitEnv(IDENTITY),
        GIT_AUTHOR_DATE: expiredIso,
        GIT_COMMITTER_DATE: expiredIso,
      },
    });
    utimesSync(unpushedDir, expiredAt, expiredAt);

    const secondOrphanDir = join(workspacesRoot, 'second-expired-orphan');
    let secondOrphanCreated = false;
    let presenceCount = 0;
    const ac = new AbortController();

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-presence' })}\n\n`,
          ),
        );
        ac.signal.addEventListener('abort', () => {
          try {
            controller.close();
          } catch {}
        });
      },
    });

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.endsWith('/api/machine/presence')) {
        presenceCount += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/workspaces/reclaimable')) {
        return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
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
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 'presence-reaper-runner',
        foreground: true,
        skillsDir: join(home, 'skills'),
        mcpConfigPath: join(home, 'mcp.json'),
        hookTimeoutMs: 5_000,
      },
      paths,
      logger,
      signal: ac.signal,
      presenceIntervalMs: 30,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      diskFloorMb: 1,
      measureDisk: () => ({ freeMb: 10_000 }),
      worker: {
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        runSession: async () => ({
          status: 'completed',
          runtimeSessionId: 'r1',
          unackedRecords: [],
        }),
      },
    });

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (!secondOrphanCreated && !existsSync(unpushedDir)) {
        mkdirSync(secondOrphanDir, { recursive: true });
        utimesSync(secondOrphanDir, expiredAt, expiredAt);
        secondOrphanCreated = true;
      }
      if (secondOrphanCreated && presenceCount >= 5) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    ac.abort();
    await handle.done.catch(() => {});
    await handle.dispose();

    expect(existsSync(unpushedDir)).toBe(false);
    expect(secondOrphanCreated).toBe(true);
    expect(existsSync(secondOrphanDir)).toBe(true);
  }, 15_000);

  test('disk guard forces immediate orphan sweep when free disk drops below floor', async () => {
    const home = join(tmpRoot, 'home');
    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-disk-test',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    const orphanDir = join(workspacesRoot, 'disk-guard-expired-orphan');
    mkdirSync(orphanDir, { recursive: true });
    const expiredAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(orphanDir, expiredAt, expiredAt);

    const ac = new AbortController();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-guard' })}\n\n`),
        );
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({
              type: 'oar.worker',
              sessionId: CONV_CLEAN_OLD,
              runtime: 'antigravity',
              prompt: 'hello',
              cwd: '/tmp',
              runEpoch: 1,
              clientMessageId: 'cm-guard-1',
            })}\n\n`,
          ),
        );
        setTimeout(() => {
          try {
            controller.close();
          } catch {}
          ac.abort();
        }, 500);
      },
    });

    const fetchImpl: typeof fetch = async (input) => {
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
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
        return new Response(
          JSON.stringify({
            sessionId: CONV_CLEAN_OLD,
            runEpoch: 1,
            accepted: 1,
            duplicates: 0,
            lastGlobalSeq: 1,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
        setTimeout(() => ac.abort(), 20);
        return new Response(JSON.stringify(oarSessionResponse(CONV_CLEAN_OLD, 'failed')), {
          status: 200,
        });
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
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 'disk-guard-orphan-runner',
        foreground: true,
        skillsDir: join(home, 'skills'),
        mcpConfigPath: join(home, 'mcp.json'),
        hookTimeoutMs: 5_000,
      },
      paths,
      logger,
      signal: ac.signal,
      presenceIntervalMs: 60_000,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      diskFloorMb: 10_000,
      measureDisk: () => ({ freeMb: 256 }),
      worker: {
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        runSession: async () => ({
          status: 'completed',
          runtimeSessionId: 'r1',
          unackedRecords: [],
        }),
      },
    });

    await handle.done.catch(() => {});
    await handle.dispose();

    expect(existsSync(orphanDir)).toBe(false);
  }, 15_000);

  test('suppresses workspace reclaim and orphan sweep error logs after runner signal is aborted', async () => {
    const home = join(tmpRoot, 'home');
    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-disk-test',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    await ws.prepare({
      projectId: 'proj-1',
      conversationId: CONV_CLEAN_OLD,
      cloneUrl: originDir,
      workspacesRoot,
      baseBranch: 'main',
      credentials: null,
    });

    const ac = new AbortController();
    let reclaimAttempted = false;
    let orphanAttempted = false;

    vi.spyOn(WorkspaceManager.prototype, 'cleanupOrphans').mockImplementation(async () => {
      orphanAttempted = true;
      ac.abort();
      throw new Error('simulated aborted orphan sweep');
    });

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-abort' })}\n\n`),
        );
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({
              type: 'oar.worker',
              sessionId: CONV_CLEAN_OLD,
              runtime: 'antigravity',
              prompt: 'hello',
              cwd: '/tmp',
              runEpoch: 1,
              clientMessageId: 'cm-abort-1',
            })}\n\n`,
          ),
        );
        ac.signal.addEventListener('abort', () => {
          try {
            controller.close();
          } catch {}
        });
      },
    });

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.endsWith('/api/machine/presence')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/workspaces/reclaimable')) {
        reclaimAttempted = true;
        ac.abort();
        throw new Error('simulated aborted reclaim');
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
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 'abort-log-runner',
        foreground: true,
        skillsDir: join(home, 'skills'),
        mcpConfigPath: join(home, 'mcp.json'),
        hookTimeoutMs: 5_000,
      },
      paths,
      logger,
      signal: ac.signal,
      presenceIntervalMs: 60_000,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      diskFloorMb: 10_000,
      measureDisk: () => ({ freeMb: 256 }),
      worker: {
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        runSession: async () => ({
          status: 'completed',
          runtimeSessionId: 'r1',
          unackedRecords: [],
        }),
      },
    });

    await handle.done.catch(() => {});
    await handle.dispose();

    expect(reclaimAttempted).toBe(true);
    expect(orphanAttempted).toBe(true);
    expect(logger.lines.some((line) => line.includes('workspace reclaim sweep failed'))).toBe(
      false,
    );
    expect(logger.lines.some((line) => line.includes('workspace orphan sweep failed'))).toBe(false);
  }, 15_000);
});
