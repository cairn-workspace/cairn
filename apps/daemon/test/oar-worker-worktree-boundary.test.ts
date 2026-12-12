import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { oarWorkerSessionOptions } from '@cairn/oar-runtime';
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

describe('OAR worker worktree boundary & shell env isolation', () => {
  let tmpRoot: string;
  let home: string;
  let workspacesRoot: string;
  let localRepoDir: string;

  beforeEach(async () => {
    stubOutInheritedGitConfig();
    tmpRoot = testTempDir('oar-worktree-boundary-');
    home = join(tmpRoot, 'home');
    workspacesRoot = join(tmpRoot, 'workspaces');
    localRepoDir = join(tmpRoot, 'owner-repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspacesRoot, { recursive: true });
    mkdirSync(localRepoDir, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: localRepoDir });
    writeFileSync(join(localRepoDir, 'README.md'), '# local project\n');
    await runGit(['add', '-A'], { cwd: localRepoDir });
    await runGit(['commit', '-m', 'initial commit'], {
      cwd: localRepoDir,
      env: commitEnv(IDENTITY),
    });
  });

  test('names the absolute worktree path in prompt/system prompt and strips foreign OLDPWD from worker shells', async () => {
    const sessionId = '01a0b880-aaaa-7000-8000-000000000011';
    const foreignCheckout = join(tmpRoot, 'foreign-integration-checkout');
    mkdirSync(foreignCheckout, { recursive: true });

    const savedEnv = {
      OLDPWD: process.env.OLDPWD,
      PWD: process.env.PWD,
      INIT_CWD: process.env.INIT_CWD,
      CAIRN_JOURNEY_REPO: process.env.CAIRN_JOURNEY_REPO,
    };
    process.env.OLDPWD = foreignCheckout;
    process.env.PWD = foreignCheckout;
    process.env.INIT_CWD = foreignCheckout;
    process.env.CAIRN_JOURNEY_REPO = foreignCheckout;

    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-boundary-test',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    let capturedEvent: OarWorkerRunInput | undefined;
    const ac = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const frame = {
      type: 'oar.worker',
      sessionId,
      runtime: 'pi',
      prompt: 'Add a note to README.md',
      workspace: {
        repoKind: 'local',
        projectId: 'proj-local-1',
        localPath: localRepoDir,
        baseBranch: 'main',
      },
      runEpoch: 1,
      clientMessageId: `cm-${sessionId}`,
      commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
    };

    try {
      const fetchImpl: typeof fetch = async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/machine/credential/')) {
          return new Response('not implemented', { status: 404 });
        }
        if (url.includes('/workspaces/reclaimable')) {
          return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
        }
        if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
          return new Response(
            JSON.stringify({
              sessionId,
              runEpoch: 1,
              accepted: 1,
              duplicates: 0,
              lastGlobalSeq: 1,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/machine/stream')) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-boundary-1' })}\n\n`,
                ),
              );
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
              ac.signal.addEventListener('abort', () => {
                try {
                  controller.close();
                } catch {}
              });
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
          return new Response(
            JSON.stringify({
              session: {
                id: sessionId,
                teamId: 'team-1',
                kind: 'worker',
                runtime: 'pi',
                machineId: 'm-boundary-test',
                status: 'completed',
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
        if (url.endsWith('/api/machine/offline')) {
          return new Response(JSON.stringify({ applied: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const runner = await connectOarMachineRunner({
        machineTools: createMachineToolService({
          serverUrl: 'http://127.0.0.1:1',
          profilesRoot: join(home, 'browser-profiles'),
        }),
        config: {
          home,
          workspacesDir: workspacesRoot,
          serverUrl: 'http://127.0.0.1:1',
          name: 'wt-boundary-runner',
          foreground: true,
          skillsDir: join(home, 'skills'),
          mcpConfigPath: join(home, 'mcp.json'),
          hookTimeoutMs: 5_000,
        },
        paths,
        logger: fakeLogger(),
        signal: ac.signal,
        release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
        probeCapabilities: async () => ({}),
        fetchImpl,
        freeDiskMb: () => 50_000,
        worker: {
          initialBackoffMs: 10,
          maxBackoffMs: 20,
          runSession: async (event) => {
            capturedEvent = event;
            resolveDone();
            return {
              status: 'completed',
              runtimeSessionId: `rt-${event.sessionId}`,
              unackedRecords: [],
            };
          },
        },
      });

      await done;
      ac.abort();
      await runner.done.catch(() => {});
      await runner.dispose();

      expect(capturedEvent).toBeDefined();
      const worktreeCwd = capturedEvent!.cwd as string;
      expect(worktreeCwd).toContain(sessionId);
      expect(capturedEvent!.prompt).toContain(worktreeCwd);
      expect(capturedEvent!.prompt).toMatch(/off limits|never cd|only working copy/i);
      expect(capturedEvent!.appendSystemPrompt).toContain(worktreeCwd);
      expect(capturedEvent!.appendSystemPrompt).toMatch(/off limits|never cd|only working copy/i);
      expect(capturedEvent!.worktreeBoundary).toEqual({
        worktreeCwd,
        forbiddenRoots: [localRepoDir, workspacesRoot],
      });

      const sessionOpts = oarWorkerSessionOptions(
        {
          cwd: worktreeCwd,
          runtime: 'pi',
          ...(capturedEvent!.env !== undefined ? { env: capturedEvent!.env } : {}),
        },
        undefined,
      );
      expect(sessionOpts.env?.OLDPWD).toBeNull();
      expect(sessionOpts.env?.PWD).toBeNull();
      expect(sessionOpts.env?.INIT_CWD).toBeNull();
      expect(sessionOpts.env?.CAIRN_JOURNEY_REPO).toBeNull();

      const childEnv: Record<string, string | undefined> = { ...process.env };
      for (const [k, v] of Object.entries(sessionOpts.env ?? {})) {
        if (v === null) delete childEnv[k];
        else childEnv[k] = v;
      }
      const spawned = spawnSync(
        'sh',
        ['-c', 'printf "%s\\n%s\\n%s\\n%s" "$(pwd)" "$OLDPWD" "$INIT_CWD" "$CAIRN_JOURNEY_REPO"'],
        { cwd: sessionOpts.cwd, env: childEnv, encoding: 'utf8' },
      );
      expect(spawned.status).toBe(0);
      const [pwdOut, oldpwdOut, initCwdOut, journeyRepoOut] = spawned.stdout.split('\n');
      expect(pwdOut).toBe(realpathSync(worktreeCwd));
      expect(oldpwdOut).toBe('');
      expect(initCwdOut).toBe('');
      expect(journeyRepoOut).toBe('');
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('attaches live worktreeBoundary to scratch workers without a workspace repo', async () => {
    const sessionId = '01a0b880-bbbb-7000-8000-000000000022';
    const paths = statePaths(home, workspacesRoot);
    saveMachineJson(paths, {
      machineId: 'm-scratch-boundary-test',
      token: 'b'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:1',
    });

    let capturedEvent: OarWorkerRunInput | undefined;
    const ac = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const frame = {
      type: 'oar.worker',
      sessionId,
      runtime: 'pi',
      prompt: 'Inspect the scratch directory',
      runEpoch: 1,
      clientMessageId: `cm-${sessionId}`,
    };

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.includes('/workspaces/reclaimable')) {
        return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
      }
      if (url.includes('/api/machine/stream')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-scratch-1' })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            ac.signal.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {}
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
        return new Response(
          JSON.stringify({
            session: {
              id: sessionId,
              teamId: 'team-1',
              kind: 'worker',
              runtime: 'pi',
              machineId: 'm-scratch-boundary-test',
              status: 'completed',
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
      if (url.endsWith('/api/machine/offline')) {
        return new Response(JSON.stringify({ applied: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const runner = await connectOarMachineRunner({
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      config: {
        home,
        workspacesDir: workspacesRoot,
        serverUrl: 'http://127.0.0.1:1',
        name: 'wt-scratch-runner',
        foreground: true,
        skillsDir: join(home, 'skills'),
        mcpConfigPath: join(home, 'mcp.json'),
        hookTimeoutMs: 5_000,
      },
      paths,
      logger: fakeLogger(),
      signal: ac.signal,
      release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
      probeCapabilities: async () => ({}),
      fetchImpl,
      freeDiskMb: () => 50_000,
      worker: {
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        runSession: async (event) => {
          capturedEvent = event;
          resolveDone();
          return {
            status: 'completed',
            runtimeSessionId: `rt-${event.sessionId}`,
            unackedRecords: [],
          };
        },
      },
    });

    await done;
    ac.abort();
    await runner.done.catch(() => {});
    await runner.dispose();

    expect(capturedEvent).toBeDefined();
    const scratchCwd = capturedEvent!.cwd as string;
    expect(scratchCwd).toContain(sessionId);
    expect(capturedEvent!.worktreeBoundary).toEqual({
      worktreeCwd: scratchCwd,
      forbiddenRoots: [workspacesRoot],
    });
  });
});
