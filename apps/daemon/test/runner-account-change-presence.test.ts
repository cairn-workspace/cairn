import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';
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

describe('runner presence after an account change', () => {
  test('an account removed on a runner built like the CLI stops being reported', async () => {
    const home = testTempDir('runner-account-change-');
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'b'.repeat(64), teamId: 'team-1', serverUrl: 'http://server' })}\n`,
    );
    const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });
    accounts.ensureAccount('devin', 'acct_dv', 'me@example.com');
    const credentials = join(home, 'accounts', 'devin', 'acct_dv', 'data', 'devin');
    mkdirSync(credentials, { recursive: true });
    writeFileSync(join(credentials, 'credentials.toml'), 'windsurf_api_key = "dummy"\n');

    const reported: Array<MachineCapabilities['accounts']> = [];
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
        if (body.capabilities?.accounts !== undefined) reported.push(body.capabilities.accounts);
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
        mcpConfigPath: join(home, 'mcp.json'),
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
    try {
      await vi.waitFor(
        () => expect(reported.at(-1)?.devin?.accounts.map((a) => a.id)).toEqual(['acct_dv']),
        { timeout: 5_000, interval: 10 },
      );

      push({ type: 'machine.account.delete', vendor: 'devin', accountId: 'acct_dv' });

      await vi.waitFor(() => expect(reported.at(-1)?.devin?.accounts).toEqual([]), {
        timeout: 5_000,
        interval: 10,
      });
    } finally {
      await runner.dispose();
    }
  });
});
