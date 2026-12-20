import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineStreamEvent } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import { statePaths } from '../src/state.js';
import { testTempDir } from './test-temp-dir.js';

const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

function sseBody(events: readonly MachineStreamEvent[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

function makeLogger() {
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

function hangUntilAbort(
  signal: AbortSignal | null | undefined,
  onAbort?: () => void,
): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const abortError = () => {
      onAbort?.();
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      abortError();
      return;
    }
    signal?.addEventListener('abort', abortError, { once: true });
  });
}

async function waitFor(check: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting after ${timeoutMs}ms`);
}

function createRunnerOptions(
  prefix: string,
  fetchImpl: typeof fetch,
  overrides: { presenceIntervalMs: number; presenceTimeoutMs: number },
) {
  const home = testTempDir(prefix);
  writeFileSync(
    join(home, 'machine.json'),
    `${JSON.stringify({ machineId: 'machine-1', token: 'b'.repeat(64), teamId: 'team-1', serverUrl: 'http://server' })}\n`,
  );
  const paths = statePaths(home, join(home, 'workspaces'));
  return {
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
    logger: makeLogger(),
    signal: new AbortController().signal,
    release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
    probeCapabilities: async () => ({}),
    machineTools: createMachineToolService({
      serverUrl: 'http://server',
      profilesRoot: join(home, 'browser-profiles'),
    }),
    fetchImpl,
    skillsSyncHomeDir: home,
    worker: { sleep: async () => {}, initialBackoffMs: 1, maxBackoffMs: 1 },
    ...overrides,
  };
}

function sseResponse(
  connectionId: string,
  signal: AbortSignal | null | undefined,
  onController?: (close: () => void) => void,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sseBody([{ type: 'hello', connectionId }])));
      const close = () => {
        try {
          controller.close();
        } catch {}
      };
      onController?.(close);
      signal?.addEventListener('abort', close, { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function handleBaseRoutes(pathname: string): Response | null {
  if (pathname === '/api/machine/credential/bind') return Response.json({ ok: true });
  if (pathname === '/api/machine/credential/challenge') return Response.json({ challenge: 'c1' });
  if (pathname === '/api/machine/credential/token') {
    return Response.json({ token: 'cmt1.machine-1.1.sig', expiresInMs: 600_000 });
  }
  if (pathname === '/api/machine/offline') return Response.json({ applied: true });
  return null;
}

describe('OAR machine presence timeout and reconnect recovery', () => {
  test('aborts a stalled presence request on timeout so subsequent heartbeats recover online state', async () => {
    let presenceAttempts = 0;
    let firstAborted = false;
    let succeededCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      const base = handleBaseRoutes(pathname);
      if (base !== null) return base;
      if (pathname === '/api/machine/presence') {
        presenceAttempts += 1;
        if (presenceAttempts === 1) {
          return hangUntilAbort(init?.signal, () => {
            firstAborted = true;
          });
        }
        succeededCount += 1;
        return Response.json({ ok: true });
      }
      if (pathname === '/api/machine/stream') return sseResponse('conn-1', init?.signal);
      throw new Error(`unexpected request ${pathname}`);
    };
    const runner = await connectOarMachineRunner(
      createRunnerOptions('oar-presence-timeout-', fetchImpl, {
        presenceIntervalMs: 30,
        presenceTimeoutMs: 50,
      }),
    );
    try {
      await waitFor(() => firstAborted && succeededCount >= 1, 1_000);
      expect(firstAborted).toBe(true);
      expect(succeededCount).toBeGreaterThanOrEqual(1);
    } finally {
      await runner.dispose();
    }
  });

  test('aborts a stalled skills/mcp sync request so presenceInFlight does not stay wedged', async () => {
    let presenceCount = 0;
    let syncAborted = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      const base = handleBaseRoutes(pathname);
      if (base !== null) return base;
      if (pathname === '/api/machine/presence') {
        presenceCount += 1;
        return Response.json({ ok: true, syncRevision: 'rev-1' });
      }
      if (pathname === '/api/machine/sync') {
        return hangUntilAbort(init?.signal, () => {
          syncAborted = true;
        });
      }
      if (pathname === '/api/machine/stream') return sseResponse('conn-sync', init?.signal);
      throw new Error(`unexpected request ${pathname}`);
    };
    const runner = await connectOarMachineRunner(
      createRunnerOptions('oar-sync-timeout-', fetchImpl, {
        presenceIntervalMs: 30,
        presenceTimeoutMs: 50,
      }),
    );
    try {
      await waitFor(() => syncAborted && presenceCount >= 2, 1_000);
      expect(syncAborted).toBe(true);
      expect(presenceCount).toBeGreaterThanOrEqual(2);
    } finally {
      await runner.dispose();
    }
  });

  test('aborts an in-flight presence from a superseded connection immediately on reconnect hello', async () => {
    let streamCount = 0;
    let closeFirstStream: (() => void) | undefined;
    let firstPresenceAborted = false;
    const seenConnectionIds: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      const base = handleBaseRoutes(pathname);
      if (base !== null) return base;
      if (pathname === '/api/machine/presence') {
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        const connectionId = String(body.connectionId ?? '');
        seenConnectionIds.push(connectionId);
        if (connectionId === 'conn-1') {
          return hangUntilAbort(init?.signal, () => {
            firstPresenceAborted = true;
          });
        }
        return Response.json({ ok: true });
      }
      if (pathname === '/api/machine/stream') {
        streamCount += 1;
        return sseResponse(`conn-${streamCount}`, init?.signal, (close) => {
          if (streamCount === 1) closeFirstStream = close;
        });
      }
      throw new Error(`unexpected request ${pathname}`);
    };
    const runner = await connectOarMachineRunner(
      createRunnerOptions('oar-reconnect-presence-', fetchImpl, {
        presenceIntervalMs: 5_000,
        presenceTimeoutMs: 10_000,
      }),
    );
    try {
      await waitFor(() => seenConnectionIds.includes('conn-1') && closeFirstStream !== undefined);
      closeFirstStream?.();
      await waitFor(() => firstPresenceAborted && seenConnectionIds.includes('conn-2'), 1_000);
      expect(firstPresenceAborted).toBe(true);
      expect(seenConnectionIds).toContain('conn-2');
    } finally {
      await runner.dispose();
    }
  });
});
