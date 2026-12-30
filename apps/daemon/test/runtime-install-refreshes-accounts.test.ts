import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineCapabilities, MachineStreamEvent } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { connectOarMachineRunner } from '../src/engine/machine-oar-runner.js';
import type { RunnerAccountsManager } from '../src/engine/oar/runner-accounts.js';
import { statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';
import { testTempDir } from './test-temp-dir.js';

const installed = vi.hoisted(() => ({ doubao: false }));

vi.mock('@cairn/oar-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cairn/oar-runtime')>();
  return {
    ...actual,
    installManagedRuntime: vi.fn(async (runtime: 'doubao') => {
      installed.doubao = true;
      const entry = {
        runtime,
        installState: 'available' as const,
        installable: true,
        authState: 'logged_out' as const,
        probedAt: 1,
      };
      return { ok: true, runtime, action: 'installed' as const, before: entry, after: entry };
    }),
  };
});

const noop = () => {};
const logger = {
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

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting after ${timeoutMs}ms`);
}

type RunnerOptions = Parameters<typeof connectOarMachineRunner>[0];

async function startRunner({
  snapshot,
  probeCapabilities = async () => ({}),
  presenceIntervalMs = 60_000,
}: {
  snapshot: RunnerAccountsManager['snapshot'];
  probeCapabilities?: RunnerOptions['probeCapabilities'];
  presenceIntervalMs?: number;
}) {
  const home = testTempDir('runtime-install-accounts-');
  writeFileSync(
    join(home, 'machine.json'),
    `${JSON.stringify({ machineId: 'machine-1', token: 'b'.repeat(64), teamId: 'team-1', serverUrl: 'http://server' })}\n`,
  );
  const paths = statePaths(home, join(home, 'workspaces'));
  const encoder = new TextEncoder();
  let push: ((event: MachineStreamEvent) => void) | undefined;
  const reported: Array<MachineCapabilities['accounts']> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/machine/credential/bind') return Response.json({ ok: true });
    if (pathname === '/api/machine/credential/challenge') return Response.json({ challenge: 'c1' });
    if (pathname === '/api/machine/credential/token') {
      return Response.json({ token: 'cmt1.machine-1.1.sig', expiresInMs: 600_000 });
    }
    if (pathname === '/api/machine/offline') return Response.json({ applied: true });
    if (pathname === '/api/machine/presence') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        capabilities?: { accounts?: MachineCapabilities['accounts'] };
      };
      reported.push(body.capabilities?.accounts);
      return Response.json({ ok: true });
    }
    if (pathname === '/api/machine/stream') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (event) =>
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          push({ type: 'hello', connectionId: 'conn-1' });
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {}
          });
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({});
  };
  const accountFacts: Pick<RunnerAccountsManager, 'watch' | 'watchObserved' | 'snapshot'> = {
    watch: () => noop,
    watchObserved: () => noop,
    snapshot,
  };
  const accounts = accountFacts as RunnerAccountsManager;
  const runner = await connectOarMachineRunner({
    config: {
      serverUrl: 'http://server',
      name: 'runner-test',
      home,
      workspacesDir: paths.workspacesDir,
      foreground: true,
      skillsDir: join(home, 'skills'),
      hookTimeoutMs: 1_000,
    },
    paths,
    logger,
    signal: new AbortController().signal,
    release: {
      version: null,
      autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
    },
    probeCapabilities,
    machineTools: createMachineToolService({
      serverUrl: 'http://server',
      profilesRoot: join(home, 'browser-profiles'),
    }),
    fetchImpl,
    skillsSyncHomeDir: home,
    worker: { sleep: async () => {}, initialBackoffMs: 1, maxBackoffMs: 1 },
    accounts,
    presenceIntervalMs,
    presenceTimeoutMs: 2_000,
  });
  await waitFor(() => reported.length > 0 && push !== undefined);
  return { reported, push: (event: MachineStreamEvent) => push?.(event), runner };
}

describe('a runtime Cairn installs on a runner', () => {
  test('reports its sign-in slot in the next presence, not after the account refresh interval', async () => {
    const { reported, push, runner } = await startRunner({
      snapshot: async () =>
        installed.doubao ? { doubao: { activeAccountId: null, accounts: [] } } : {},
    });
    try {
      expect(reported.at(-1)?.doubao).toBeUndefined();
      push({ type: 'runtime.update', runtime: 'doubao' });
      await waitFor(() => reported.at(-1)?.doubao !== undefined);
      expect(reported.at(-1)?.doubao).toEqual({ activeAccountId: null, accounts: [] });
    } finally {
      await runner.dispose();
    }
  });
});

describe('a runtime signed out outside Cairn', () => {
  test('reports its account signed out once the runtime probe sees it, not after the account refresh interval', async () => {
    let signedIn = true;
    const { reported, runner } = await startRunner({
      presenceIntervalMs: 20,
      probeCapabilities: async () => ({
        runtimes: [
          {
            runtime: 'doubao',
            installState: 'available',
            installable: true,
            authState: signedIn ? 'logged_in' : 'logged_out',
            probedAt: 1,
          },
        ],
      }),
      snapshot: async () => ({
        doubao: {
          activeAccountId: 'doubao-1',
          accounts: [
            {
              id: 'doubao-1',
              label: '豆包',
              state: signedIn ? 'signed-in' : 'expired',
              paused: false,
            },
          ],
        },
      }),
    });
    try {
      expect(reported.at(-1)?.doubao?.accounts[0]?.state).toBe('signed-in');
      signedIn = false;
      await waitFor(() => reported.at(-1)?.doubao?.accounts[0]?.state === 'expired');
    } finally {
      await runner.dispose();
    }
  });
});
