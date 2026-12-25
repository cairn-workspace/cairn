import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineAccountChangeReply, MachineCapabilities } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';
import { statePaths } from '../src/state.js';
import { testTempDir } from './test-temp-dir.js';

const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;
const silent = () => {};
const logger = {
  raw: silent,
  prefixed: silent,
  supervisor: silent,
  machine: silent,
  step: silent,
  workspace: silent,
  recover: silent,
  wake: silent,
  mcp: silent,
  skills: silent,
  gate: silent,
  trust: silent,
};

function sse(event: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

function runnerHome(): string {
  const home = testTempDir('runner-account-change-');
  writeFileSync(
    join(home, 'machine.json'),
    `${JSON.stringify({ machineId: 'machine-1', token: 'b'.repeat(64), teamId: 'team-1', serverUrl: 'http://server' })}\n`,
  );
  return home;
}

async function connectRunnerBuiltLikeTheCli(home: string, accounts: RunnerAccountsManager) {
  const reported: Array<MachineCapabilities['accounts']> = [];
  const confirmations: Array<{ requestId: string } & MachineAccountChangeReply> = [];
  const timeline: Array<
    | { kind: 'presence'; accounts: MachineCapabilities['accounts'] }
    | { kind: 'login-event'; state: string; vendor: string; accountId?: string }
  > = [];
  let push: (event: unknown) => void = () => {};
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (url.pathname === '/api/machine/credential/bind') return Response.json({ ok: true });
    if (url.pathname === '/api/machine/credential/challenge') {
      return Response.json({ challenge: 'challenge-1' });
    }
    if (url.pathname === '/api/machine/credential/token') {
      return Response.json({ token: 'cmt1.machine-1.1.sig', expiresInMs: 600_000 });
    }
    if (url.pathname === '/api/machine/presence') {
      if (body.capabilities?.accounts !== undefined) {
        reported.push(body.capabilities.accounts);
        timeline.push({ kind: 'presence', accounts: body.capabilities.accounts });
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === '/api/machine/accounts/login/event') {
      timeline.push({
        kind: 'login-event',
        state: body.state,
        vendor: body.vendor,
        ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
      });
      return Response.json({ ok: true });
    }
    if (url.pathname.startsWith('/api/machine/accounts/change/')) {
      confirmations.push({ requestId: url.pathname.split('/').at(-1) ?? '', ...body });
      return Response.json({ ok: true });
    }
    if (url.pathname === '/api/machine/offline') return Response.json({ applied: true });
    if (url.pathname === '/api/machine/stream') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (event) => controller.enqueue(sse(event));
          push({ type: 'hello', connectionId: 'connection-live' });
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {}
          });
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  };
  const paths = statePaths(home, join(home, 'workspaces'));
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
    release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
    probeCapabilities: async () => ({}),
    machineTools: createMachineToolService({
      serverUrl: 'http://server',
      profilesRoot: join(home, 'browser-profiles'),
    }),
    accounts,
    fetchImpl,
    presenceIntervalMs: 60_000,
    worker: { sleep: async () => {}, initialBackoffMs: 1, maxBackoffMs: 1 },
  });
  return { reported, confirmations, timeline, push: (event: unknown) => push(event), runner };
}

function legacyDevinRunner(home: string): RunnerAccountsManager {
  const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });
  accounts.ensureAccount('devin', 'static-devin', 'Devin 订阅');
  const credentials = join(home, 'accounts', 'devin', 'static-devin', 'data', 'devin');
  mkdirSync(credentials, { recursive: true });
  writeFileSync(join(credentials, 'credentials.toml'), 'windsurf_api_key = "dummy"\n');
  return accounts;
}

const NOT_INSTALLED: RunnerAccountRuntime = {
  installation: async () => ({ kind: 'not_found' }),
  sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
  refusedSessionOptions: {},
  manualCompaction: { kind: 'unsupported', reason: 'not supported' },
  listModels: async () => ({ kind: 'ok', models: [] }),
  authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
};

describe('runner presence after an account change', () => {
  test('an account removed on a runner built like the CLI stops being reported', async () => {
    const home = runnerHome();
    const { reported, push, runner } = await connectRunnerBuiltLikeTheCli(
      home,
      legacyDevinRunner(home),
    );
    try {
      await vi.waitFor(
        () => expect(reported.at(-1)?.devin?.accounts.map((a) => a.id)).toEqual(['static-devin']),
        { timeout: 5_000, interval: 10 },
      );

      push({ type: 'machine.account.delete', vendor: 'devin', accountId: 'static-devin' });

      await vi.waitFor(() => expect(reported.at(-1)?.devin?.accounts).toEqual([]), {
        timeout: 5_000,
        interval: 10,
      });
    } finally {
      await runner.dispose();
    }
  });
});

describe('the runner confirms an owner account change', () => {
  test('a removal it carried out is confirmed as done', async () => {
    const home = runnerHome();
    const { confirmations, push, reported, runner } = await connectRunnerBuiltLikeTheCli(
      home,
      legacyDevinRunner(home),
    );
    try {
      await vi.waitFor(() => expect(reported.length).toBeGreaterThan(0), { timeout: 5_000 });
      push({
        type: 'machine.account.delete',
        vendor: 'devin',
        accountId: 'static-devin',
        requestId: 'req-remove-static-devin',
      });

      await vi.waitFor(
        () =>
          expect(confirmations).toEqual([
            {
              requestId: 'req-remove-static-devin',
              connectionId: 'connection-live',
              result: { status: 'done' },
            },
          ]),
        { timeout: 5_000, interval: 10 },
      );
    } finally {
      await runner.dispose();
    }
  });

  test('a removal that could not sign the vendor out is refused with that reason', async () => {
    const home = runnerHome();
    const accounts = new RunnerAccountsManager({
      home,
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((vendor) => [
          vendor,
          vendor !== 'codebuddy'
            ? NOT_INSTALLED
            : {
                ...NOT_INSTALLED,
                installation: async () => ({
                  kind: 'available',
                  via: 'executable',
                  command: 'codebuddy',
                  version: '9.9.9',
                }),
                logout: async () => ({ kind: 'failed', reason: 'timed_out' }),
              },
        ]),
      ) as Record<(typeof RUNNER_ACCOUNT_VENDORS)[number], RunnerAccountRuntime>,
    });
    accounts.ensureAccount('codebuddy', 'acct_cb', 'cb-owner');
    const { confirmations, push, reported, runner } = await connectRunnerBuiltLikeTheCli(
      home,
      accounts,
    );
    try {
      await vi.waitFor(() => expect(reported.length).toBeGreaterThan(0), { timeout: 5_000 });
      push({
        type: 'machine.account.delete',
        vendor: 'codebuddy',
        accountId: 'acct_cb',
        requestId: 'req-remove-codebuddy',
      });

      await vi.waitFor(
        () =>
          expect(confirmations).toEqual([
            expect.objectContaining({
              requestId: 'req-remove-codebuddy',
              result: expect.objectContaining({ status: 'refused', refusal: 'still-signed-in' }),
            }),
          ]),
        { timeout: 5_000, interval: 10 },
      );
      expect(accounts.listVendorAccounts('codebuddy').map((account) => account.id)).toEqual([
        'acct_cb',
      ]);
    } finally {
      await runner.dispose();
    }
  });

  test('importing a host login flushes presence without detected before reporting completed', async () => {
    const home = runnerHome();
    const accounts = new RunnerAccountsManager({
      home,
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((vendor) => [
          vendor,
          vendor !== 'antigravity'
            ? NOT_INSTALLED
            : {
                ...NOT_INSTALLED,
                installation: async () => ({
                  kind: 'available',
                  via: 'executable',
                  command: 'agy',
                  version: '1.0.0',
                }),
                authStatus: async () => ({
                  kind: 'logged_in',
                  source: 'cli',
                  account: { email: 'agy@example.com' },
                }),
              },
        ]),
      ) as Record<(typeof RUNNER_ACCOUNT_VENDORS)[number], RunnerAccountRuntime>,
    });
    const { reported, timeline, push, runner } = await connectRunnerBuiltLikeTheCli(home, accounts);
    try {
      await vi.waitFor(
        () =>
          expect(reported.at(-1)?.antigravity?.detected).toEqual({ identity: 'agy@example.com' }),
        { timeout: 5_000, interval: 10 },
      );

      push({
        type: 'machine.account.login.start',
        loginId: 'L-import-agy',
        vendor: 'antigravity',
        mode: 'import',
      });

      await vi.waitFor(
        () =>
          expect(
            timeline.some(
              (ev) =>
                ev.kind === 'login-event' &&
                ev.vendor === 'antigravity' &&
                ev.state === 'completed',
            ),
          ).toBe(true),
        { timeout: 5_000, interval: 10 },
      );

      const completedIdx = timeline.findIndex(
        (ev) =>
          ev.kind === 'login-event' && ev.vendor === 'antigravity' && ev.state === 'completed',
      );
      const updatedPresenceIdx = timeline.findIndex(
        (ev) =>
          ev.kind === 'presence' &&
          ev.accounts?.antigravity?.detected === undefined &&
          (ev.accounts?.antigravity?.accounts.length ?? 0) === 1,
      );
      expect(updatedPresenceIdx).toBeGreaterThanOrEqual(0);
      expect(updatedPresenceIdx).toBeLessThan(completedIdx);
    } finally {
      await runner.dispose();
    }
  });
});
