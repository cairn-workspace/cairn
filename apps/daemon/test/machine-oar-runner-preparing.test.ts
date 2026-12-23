import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { commitEnv, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import { saveMachineJson, statePaths } from '../src/state.js';
import { WorkspacePortAllocator } from '../src/workspace-port-allocator.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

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

interface RecordedStatus {
  status: string;
  preparing?: { step: string; since: number };
}

interface RecordedAppendRecord {
  kind: string;
  payload: Record<string, unknown>;
}

async function runScenario(opts: {
  sessionId: string;
  workspace?: {
    repoKind: 'local';
    projectId: string;
    localPath: string;
    baseBranch: string;
  };
  runSession?: () => Promise<{
    status: 'completed' | 'failed';
    runtimeSessionId: null;
    unackedRecords: [];
    error?: string;
  }>;
}) {
  stubOutInheritedGitConfig();
  const tmpRoot = testTempDir('oar-runner-preparing-');
  const home = join(tmpRoot, 'home');
  const workspacesRoot = join(tmpRoot, 'workspaces');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspacesRoot, { recursive: true });

  const paths = statePaths(home, workspacesRoot);
  saveMachineJson(paths, {
    machineId: 'm-prep-test',
    token: 'b'.repeat(64),
    teamId: 'team-1',
    serverUrl: 'http://127.0.0.1:1',
  });

  const statuses: RecordedStatus[] = [];
  const appended: RecordedAppendRecord[] = [];
  const timeline: string[] = [];
  const ac = new AbortController();
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const frame = {
    type: 'oar.worker',
    sessionId: opts.sessionId,
    runtime: 'pi',
    prompt: 'Inspect repo',
    ...(opts.workspace !== undefined ? { workspace: opts.workspace } : {}),
    runEpoch: 1,
    clientMessageId: `cm-${opts.sessionId}`,
    commitIdentity: IDENTITY,
    taskTitle: 'test preparing steps',
  };

  const encoder = new TextEncoder();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/machine/stream')) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-1' })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
          ac.signal.addEventListener(
            'abort',
            () => {
              try {
                controller.close();
              } catch {}
            },
            { once: true },
          );
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.includes('/api/machine/credential/')) {
      return new Response('not implemented', { status: 404 });
    }
    if (url.includes('/workspaces/reclaimable')) {
      return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { records?: RecordedAppendRecord[] };
      for (const rec of body.records ?? []) appended.push(rec);
      return new Response(
        JSON.stringify({
          sessionId: opts.sessionId,
          runEpoch: 1,
          accepted: body.records?.length ?? 0,
          duplicates: 0,
          lastGlobalSeq: appended.length,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as RecordedStatus;
      statuses.push(body);
      if (body.preparing !== undefined) {
        timeline.push(`preparing:${body.preparing.step}`);
      } else {
        timeline.push(`status:${body.status}`);
      }
      if (body.status === 'failed' || body.status === 'completed') resolveDone();
      return new Response(
        JSON.stringify({
          session: {
            id: opts.sessionId,
            teamId: 'team-1',
            kind: 'worker',
            runtime: 'pi',
            machineId: 'm-prep-test',
            status: body.status,
            runEpoch: 1,
            nextGlobalSeq: 1,
            epochCursors: {},
            checkpointEveryRecords: 100,
            disposeAfterIdleMs: null,
            createdAt: 0,
            updatedAt: 0,
            closedAt: null,
          },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const handle = await connectOarMachineRunner({
    config: {
      home,
      workspacesDir: workspacesRoot,
      serverUrl: 'http://127.0.0.1:1',
      name: 'prep-test-runner',
      foreground: true,
      skillsDir: join(home, 'skills'),
      hookTimeoutMs: 5_000,
    },
    paths,
    logger: fakeLogger(),
    signal: ac.signal,
    release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
    probeCapabilities: async () => ({}),
    machineTools: createMachineToolService({
      serverUrl: 'http://127.0.0.1:1',
      profilesRoot: join(home, 'browser-profiles'),
    }),
    fetchImpl,
    measureDisk: () => ({ freeMb: 50_000 }),
    portAllocator: new WorkspacePortAllocator({
      rangeStart: 41_000,
      rangeEnd: 41_039,
      blockSize: 10,
    }),
    worker: {
      initialBackoffMs: 10,
      maxBackoffMs: 20,
      runSession: async (_event, ctx) => {
        timeline.push('runSession');
        const result = opts.runSession
          ? await opts.runSession()
          : { status: 'completed' as const, runtimeSessionId: null, unackedRecords: [] as [] };
        await ctx.reportStatus({
          sessionId: opts.sessionId,
          runEpoch: 1,
          status: result.status,
        });
        return result;
      },
    },
  });

  await Promise.race([
    done,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('timed out waiting for worker completion')), 15_000),
    ),
  ]);
  ac.abort();
  await handle.done.catch(() => {});
  await handle.dispose();
  return { statuses, appended, timeline };
}

async function createLocalRepo(withFailingSetup = false): Promise<string> {
  const dir = testTempDir('oar-prep-repo-');
  await runGit(['init', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# project\n');
  if (withFailingSetup) {
    mkdirSync(join(dir, '.agents'), { recursive: true });
    const setupPath = join(dir, '.agents', 'setup');
    writeFileSync(setupPath, '#!/bin/sh\necho setup boom >&2\nexit 7\n');
    chmodSync(setupPath, 0o755);
  }
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'init'], { cwd: dir, env: commitEnv(IDENTITY) });
  return dir;
}

describe('machine-oar-runner preparing step reporting', () => {
  test('reports fetching, worktree, dependencies, and starting-agent with timestamps before runSession', async () => {
    const localPath = await createLocalRepo(false);
    const { statuses, timeline } = await runScenario({
      sessionId: '01a0b880-cccc-7000-8000-000000000001',
      workspace: { repoKind: 'local', projectId: 'proj-1', localPath, baseBranch: 'main' },
    });

    const preparing = statuses.flatMap((s) => (s.preparing ? [s.preparing] : []));
    expect(preparing.map((p) => p.step)).toEqual([
      'fetching',
      'worktree',
      'dependencies',
      'starting-agent',
    ]);
    for (const entry of preparing) {
      expect(typeof entry.since).toBe('number');
      expect(entry.since).toBeGreaterThan(0);
    }
    expect(timeline.slice(0, 5)).toEqual([
      'preparing:fetching',
      'preparing:worktree',
      'preparing:dependencies',
      'preparing:starting-agent',
      'runSession',
    ]);
  });

  test('names fetching when repository preparation fails during fetching', async () => {
    const missingPath = join(testTempDir('oar-prep-missing-'), 'does-not-exist');
    const { appended } = await runScenario({
      sessionId: '01a0b880-cccc-7000-8000-000000000002',
      workspace: {
        repoKind: 'local',
        projectId: 'proj-2',
        localPath: missingPath,
        baseBranch: 'main',
      },
    });

    const errorRec = appended.find((rec) => rec.kind === 'error');
    expect(errorRec).toBeDefined();
    expect(String(errorRec?.payload.message ?? errorRec?.payload.reason)).toContain('fetching');
  });

  test('names dependencies when setup hook fails during dependencies', async () => {
    const localPath = await createLocalRepo(true);
    const { appended, statuses } = await runScenario({
      sessionId: '01a0b880-cccc-7000-8000-000000000003',
      workspace: { repoKind: 'local', projectId: 'proj-3', localPath, baseBranch: 'main' },
    });

    expect(statuses.flatMap((s) => (s.preparing ? [s.preparing.step] : []))).toEqual([
      'fetching',
      'worktree',
      'dependencies',
    ]);
    const errorRec = appended.find((rec) => rec.kind === 'error');
    expect(errorRec).toBeDefined();
    expect(String(errorRec?.payload.message ?? errorRec?.payload.reason)).toContain('dependencies');
  });

  test('names starting-agent when runner fails before first record', async () => {
    const { appended, statuses } = await runScenario({
      sessionId: '01a0b880-cccc-7000-8000-000000000004',
      runSession: async () => ({
        status: 'failed',
        runtimeSessionId: null,
        unackedRecords: [],
        error: 'spawn ENOENT',
      }),
    });

    expect(statuses.flatMap((s) => (s.preparing ? [s.preparing.step] : []))).toEqual([
      'starting-agent',
    ]);
    const errorRec = appended.find((rec) => rec.kind === 'error');
    expect(errorRec).toBeDefined();
    expect(String(errorRec?.payload.message ?? errorRec?.payload.reason)).toContain(
      'starting-agent',
    );
  });
});
