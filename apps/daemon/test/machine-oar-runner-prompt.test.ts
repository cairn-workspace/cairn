import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { commitEnv, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import type { OarWorkerRunInput } from '../src/runtime/oar/worker-adapter.js';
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

async function runWorkspaceDispatchWithPrompt(
  appendSystemPrompt?: string,
  portAllocator?: WorkspacePortAllocator,
): Promise<OarWorkerRunInput> {
  stubOutInheritedGitConfig();
  const tmpRoot = testTempDir('oar-runner-prompt-');
  const home = join(tmpRoot, 'home');
  const workspacesRoot = join(tmpRoot, 'workspaces');
  const localRepoDir = join(tmpRoot, 'owner-repo');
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

  const paths = statePaths(home, workspacesRoot);
  saveMachineJson(paths, {
    machineId: 'm-prompt-test',
    token: 'b'.repeat(64),
    teamId: 'team-1',
    serverUrl: 'http://127.0.0.1:1',
  });

  const sessionId = '01a0b880-bbbb-7000-8000-000000000022';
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
    prompt: 'Inspect README.md',
    ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
    workspace: {
      repoKind: 'local',
      projectId: 'proj-prompt-1',
      localPath: localRepoDir,
      baseBranch: 'main',
    },
    runEpoch: 1,
    clientMessageId: `cm-${sessionId}`,
    commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
    taskTitle: 'fix(web): ghost card',
  };

  const encoder = new TextEncoder();
  const fetchImpl: typeof fetch = async (input) => {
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
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
      return new Response(
        JSON.stringify({
          session: {
            id: sessionId,
            teamId: 'team-1',
            kind: 'worker',
            runtime: 'pi',
            machineId: 'm-prompt-test',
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
      name: 'prompt-test-runner',
      foreground: true,
      skillsDir: join(home, 'skills'),
      hookTimeoutMs: 5_000,
    },
    paths,
    logger: fakeLogger(),
    signal: ac.signal,
    release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
    probeCapabilities: async () => ({}),
    fetchImpl,
    measureDisk: () => ({ freeMb: 50_000 }),
    ...(portAllocator !== undefined ? { portAllocator } : {}),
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
  return capturedEvent!;
}

describe('machine-oar-runner appendSystemPrompt composition', () => {
  test('preserves trimmed caller appendSystemPrompt ahead of workspace instructions', async () => {
    const captured = await runWorkspaceDispatchWithPrompt('  Preserve custom team guidance.  ');
    const prompt = captured.appendSystemPrompt ?? '';
    expect(prompt).toContain('Preserve custom team guidance.');
    expect(prompt).toContain('[Workspace]');
    expect(prompt.startsWith('Preserve custom team guidance.\n\n')).toBe(true);
  });

  test('omits blank appendSystemPrompt while keeping workspace instructions', async () => {
    const captured = await runWorkspaceDispatchWithPrompt('   ');
    const prompt = captured.appendSystemPrompt ?? '';
    expect(prompt.startsWith('[Workspace]')).toBe(true);
  });

  test('a commit the worker makes itself carries the dispatched identity even with no git config in its HOME', async () => {
    const captured = await runWorkspaceDispatchWithPrompt();
    const home = testTempDir('oar-runner-bare-home-');
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'config'),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      ...captured.env,
    };
    expect(captured.env?.CAIRN_TASK_TITLE).toBe('fix(web): ghost card');
    const cwd = captured.cwd ?? '';
    writeFileSync(join(cwd, 'worker.txt'), 'by the worker\n');
    execFileSync('git', ['add', 'worker.txt'], { cwd, env });
    execFileSync('git', ['commit', '-m', 'feat: worker change'], { cwd, env });

    const who = await runGit(['log', '-1', '--format=%an <%ae> | %cn <%ce>'], { cwd });
    expect(who.stdout.trim()).toBe('Owner <cairn@localhost> | Owner <cairn@localhost>');
  });

  test('allocates exclusive worktree ports into worker env and releases the slot on session exit', async () => {
    const allocator = new WorkspacePortAllocator({
      rangeStart: 25_000,
      rangeEnd: 25_029,
      blockSize: 10,
      isPortFree: async () => true,
    });
    const first = await runWorkspaceDispatchWithPrompt(undefined, allocator);
    expect(first.env?.PORT).toBe('25000');
    expect(first.env?.VITE_PORT).toBe('25001');
    expect(first.env?.CAIRN_PORT_BASE).toBe('25000');
    expect(first.env?.CAIRN_PORT_END).toBe('25009');
    expect(first.env?.CAIRN_PORT_RANGE).toBe('25000-25009');
    expect(first.appendSystemPrompt).toContain('Allocated local ports: 25000-25009');
    expect(allocator.activeCount).toBe(0);

    const second = await runWorkspaceDispatchWithPrompt(undefined, allocator);
    expect(second.env?.CAIRN_PORT_BASE).toBe('25000');
    expect(allocator.activeCount).toBe(0);
  });
});
