import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createPreparingStepTracker } from '../src/engine/machine-oar-runner/preparing-step.js';
import { connectOarMachineRunner } from '../src/engine/machine-oar-runner.js';
import { createDaemonLogger } from '../src/machine/log.js';
import { saveMachineJson, statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';
import { hydrateWorktreeDeps } from '../src/workspace/deps-template.js';
import { commitEnv, runGit } from '../src/workspace/git/index.js';
import { WorkspacePortAllocator } from '../src/workspace/port-allocator.js';
import { prepareWorktreeWorkspace } from '../src/workspace/prepare.js';
import { fakeLogger } from './fake-logger.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

function httpError(status: number, code: string, message = `HTTP ${status}: ${code}`): Error {
  return Object.assign(new Error(message), { status, body: JSON.stringify({ code }) });
}

async function createLocalRepo(opts?: {
  setupScript?: string;
  resumeScript?: string;
}): Promise<string> {
  stubOutInheritedGitConfig();
  const dir = testTempDir('oar-prep-abort-repo-');
  await runGit(['init', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# project\n');
  if (opts?.setupScript !== undefined || opts?.resumeScript !== undefined) {
    mkdirSync(join(dir, '.agents'), { recursive: true });
    if (opts.setupScript !== undefined) {
      const setupPath = join(dir, '.agents', 'setup');
      writeFileSync(setupPath, opts.setupScript);
      chmodSync(setupPath, 0o755);
    }
    if (opts.resumeScript !== undefined) {
      const resumePath = join(dir, '.agents', 'resume');
      writeFileSync(resumePath, opts.resumeScript);
      chmodSync(resumePath, 0o755);
    }
  }
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'init'], { cwd: dir, env: commitEnv(IDENTITY) });
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('preparing-step 409/404 abort propagation', () => {
  test('aborts tracker signal on 409 session_closed / stale_run_epoch and stops subsequent step reports', async () => {
    const reported: string[] = [];
    const logs: string[] = [];
    const onSessionClosed = vi.fn();
    const tracker = createPreparingStepTracker({
      sessionId: 'sess-409',
      runEpoch: 1,
      reportStatus: async (body) => {
        reported.push(body.preparing?.step ?? body.status);
        if (body.preparing?.step === 'worktree') {
          throw httpError(409, 'session_closed');
        }
      },
      hasFirstRecord: () => false,
      log: (line) => logs.push(line),
      onSessionClosed,
    });

    expect(tracker.signal.aborted).toBe(false);
    tracker.report('fetching');
    tracker.report('worktree');
    await vi.waitFor(() => expect(tracker.signal.aborted).toBe(true));

    tracker.report('dependencies');
    await tracker.flush();

    expect(reported).toEqual(['fetching', 'worktree']);
    expect(tracker.closeRejection()).toBeInstanceOf(Error);
    expect(onSessionClosed).toHaveBeenCalledTimes(1);
  });

  test('does not abort tracker signal on transient 503 status errors', async () => {
    const reported: string[] = [];
    const tracker = createPreparingStepTracker({
      sessionId: 'sess-503',
      runEpoch: 1,
      reportStatus: async (body) => {
        reported.push(body.preparing?.step ?? body.status);
        if (body.preparing?.step === 'fetching') {
          throw httpError(503, 'unavailable');
        }
      },
      hasFirstRecord: () => false,
      log: () => {},
    });

    tracker.report('fetching');
    tracker.report('worktree');
    await tracker.flush();

    expect(tracker.signal.aborted).toBe(false);
    expect(tracker.closeRejection()).toBeUndefined();
    expect(reported).toEqual(['fetching', 'worktree']);
  });
});

describe('cancellable workspace preparation and partial cleanup', () => {
  test('aborts in-flight setup hook promptly and removes newly created partial worktree', async () => {
    const startedMarker = join(testTempDir('oar-hook-marker-'), 'started');
    const localPath = await createLocalRepo({
      setupScript: `#!/bin/sh\necho started > "${startedMarker}"\nsleep 30\n`,
    });
    const workspacesRoot = testTempDir('oar-ws-abort-new-');
    const ac = new AbortController();
    const ctx = {
      logger: createDaemonLogger({ level: 'silent' }),
      hookTimeoutMs: 30_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => fn(),
    };

    const startedAt = Date.now();
    const preparePromise = prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-abort-new',
      conversationId: 'conv-abort-new',
      cloneUrl: localPath,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
      signal: ac.signal,
    });

    await vi.waitFor(() => expect(existsSync(startedMarker)).toBe(true), { timeout: 5_000 });
    ac.abort(new Error('409 session_closed'));

    await expect(preparePromise).rejects.toThrow(/abort|closed/i);
    expect(Date.now() - startedAt).toBeLessThan(8_000);
    expect(existsSync(join(workspacesRoot, 'conv-abort-new'))).toBe(false);
  });

  test('aborting resume hook on an existing healthy worktree preserves the worktree directory', async () => {
    const resumeMarker = join(testTempDir('oar-resume-marker-'), 'started');
    const localPath = await createLocalRepo({
      resumeScript: `#!/bin/sh\necho resumed > "${resumeMarker}"\nsleep 30\n`,
    });
    const workspacesRoot = testTempDir('oar-ws-abort-reuse-');
    const ctx = {
      logger: createDaemonLogger({ level: 'silent' }),
      hookTimeoutMs: 30_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => fn(),
    };

    const first = await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-abort-reuse',
      conversationId: 'conv-abort-reuse',
      cloneUrl: localPath,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
    });
    expect(existsSync(first.cwd)).toBe(true);

    const ac = new AbortController();
    const second = prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-abort-reuse',
      conversationId: 'conv-abort-reuse',
      cloneUrl: localPath,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
      signal: ac.signal,
    });

    await vi.waitFor(() => expect(existsSync(resumeMarker)).toBe(true), { timeout: 5_000 });
    ac.abort(new Error('409 session_closed'));

    await expect(second).rejects.toThrow(/abort|closed/i);
    expect(existsSync(first.cwd)).toBe(true);
    expect(existsSync(join(first.cwd, 'README.md'))).toBe(true);
  });

  test('hydrateWorktreeDeps aborts an in-flight copy command and removes partial node_modules', async () => {
    const root = testTempDir('oar-deps-abort-');
    const worktreeDir = join(root, 'wt');
    const templateDir = join(root, 'proj-1', '.cairn-deps-template');
    mkdirSync(join(templateDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(join(worktreeDir, 'package.json'), '{"name":"t"}');
    writeFileSync(join(worktreeDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');

    const ac = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const promise = hydrateWorktreeDeps({
      workspacesRoot: root,
      projectId: 'proj-1',
      worktreeDir,
      platform: 'linux',
      signal: ac.signal,
      execCommand: async (_cmd, _args, opts) => {
        seenSignal = opts.signal;
        mkdirSync(join(worktreeDir, 'node_modules'), { recursive: true });
        writeFileSync(join(worktreeDir, 'node_modules', 'partial'), 'dirty');
        await new Promise<void>((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
        return { ok: false, code: null, stderr: 'aborted' };
      },
    });

    await vi.waitFor(() => expect(seenSignal).toBeDefined());
    ac.abort(new Error('409 session_closed'));

    await expect(promise).rejects.toThrow(/abort|closed/i);
    expect(existsSync(join(worktreeDir, 'node_modules'))).toBe(false);
  });

  test('aborts immediately while waiting for project lock without running inside lock', async () => {
    const localPath = await createLocalRepo();
    const workspacesRoot = testTempDir('oar-ws-lock-abort-');
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let entered = false;
    const ctx = {
      logger: createDaemonLogger({ level: 'silent' }),
      hookTimeoutMs: 5_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => {
        await lockHeld;
        entered = true;
        return await fn();
      },
    };

    const ac = new AbortController();
    const startedAt = Date.now();
    const promise = prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-lock',
      conversationId: 'conv-lock',
      cloneUrl: localPath,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
      signal: ac.signal,
    });

    ac.abort(new Error('409 stale_run_epoch'));
    await expect(promise).rejects.toThrow(/abort|stale_run_epoch/i);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(entered).toBe(false);

    releaseLock();
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(join(workspacesRoot, 'conv-lock'))).toBe(false);
  });
});

describe('machine-oar-runner aborts workspace prepare on 409 session_closed', () => {
  test('stops preparing before setup hook runs, cleans partial worktree, and skips refusal append spam', async () => {
    const hookSentinel = join(testTempDir('oar-409-sentinel-'), 'setup-ran');
    const localPath = await createLocalRepo({
      setupScript: `#!/bin/sh\necho ran > "${hookSentinel}"\nsleep 20\n`,
    });
    const tmpRoot = testTempDir('oar-runner-409-');
    const home = join(tmpRoot, 'home');
    const workspacesRoot = join(tmpRoot, 'workspaces');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspacesRoot, { recursive: true });

    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-409-test',
      token: 'c'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    const sessionId = '01a0b880-dddd-7000-8000-000000000409';
    const appended: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const statusSteps: string[] = [];
    const ac = new AbortController();
    let runSessionCalled = false;

    const frame = {
      type: 'oar.worker',
      sessionId,
      runtime: 'pi',
      prompt: 'Inspect repo',
      workspace: {
        repoKind: 'local' as const,
        projectId: 'proj-409',
        localPath,
        baseBranch: 'main',
      },
      runEpoch: 1,
      clientMessageId: `cm-${sessionId}`,
      commitIdentity: IDENTITY,
      taskTitle: 'test 409 abort',
    };

    const encoder = new TextEncoder();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/machine/stream')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-409' })}\n\n`,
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
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          records?: Array<{ kind: string; payload: Record<string, unknown> }>;
        };
        for (const rec of body.records ?? []) appended.push(rec);
        return new Response(JSON.stringify({ code: 'session_closed', error: 'session closed' }), {
          status: 409,
        });
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          status: string;
          preparing?: { step: string };
        };
        const step = body.preparing?.step ?? body.status;
        statusSteps.push(step);
        if (step === 'fetching' || step === 'worktree') {
          return new Response(JSON.stringify({ code: 'session_closed', error: 'session closed' }), {
            status: 409,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const startedAt = Date.now();
    const handle = await connectOarMachineRunner({
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 'prep-409-runner',
        foreground: true,
        skillsDir: join(home, 'skills'),
        hookTimeoutMs: 20_000,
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
        rangeStart: 41_100,
        rangeEnd: 41_139,
        blockSize: 10,
      }),
      worker: {
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        runSession: async () => {
          runSessionCalled = true;
          return { status: 'completed', runtimeSessionId: null, unackedRecords: [] };
        },
      },
    });

    await vi.waitFor(
      () => {
        expect(statusSteps).toContain('fetching');
        expect(handle.stream.dispatcher.inFlightCount).toBe(0);
      },
      { timeout: 8_000 },
    );
    expect(Date.now() - startedAt).toBeLessThan(8_000);
    expect(runSessionCalled).toBe(false);
    expect(existsSync(hookSentinel)).toBe(false);
    expect(existsSync(join(workspacesRoot, sessionId))).toBe(false);
    expect(appended).toEqual([]);

    ac.abort();
    await handle.done.catch(() => {});
    await handle.dispose();
  });
});
