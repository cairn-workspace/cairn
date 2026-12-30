import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  ensureHostToolsReadyAfterOpen,
  HostToolsUnavailableError,
} from '../src/engine/adapter-host-tools-readiness.js';
import {
  DEFAULT_FINISHED_KEEPALIVE_TTL_MS,
  OarWorkerLifecycle,
  type WorkerLifecycleClock,
  type WorkerLifecycleTimer,
} from '../src/engine/lifecycle.js';
import { type HostToolDefinition, startHostToolsBridge } from '../src/mcp/mcp.js';
import { type HttpHostToolsBridge, startHttpHostToolsBridge } from '../src/mcp/mcp-http-bridge.js';

function createFakeClock(start = 10_000) {
  let current = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const clock: WorkerLifecycleClock = {
    now: () => current,
    setTimer(delayMs, callback): WorkerLifecycleTimer {
      const id = nextId++;
      timers.set(id, { at: current + delayMs, cb: callback });
      return {
        cancel() {
          timers.delete(id);
        },
      };
    },
  };
  const advance = (ms: number) => {
    current += ms;
    while (true) {
      const due = [...timers.entries()]
        .filter(([, entry]) => entry.at <= current)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      due[1].cb();
    }
  };
  return { clock, advance };
}

const SAMPLE_TOOL: HostToolDefinition = {
  name: 'ask_user',
  description: 'Ask the owner a question',
  inputSchema: { type: 'object', properties: {} },
  alwaysLoad: true,
  invoke: () => 'ok',
};

async function postHttpRpc(
  bridge: HttpHostToolsBridge,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; sessionId: string | null }> {
  if (!('url' in bridge.server)) throw new Error('expected HTTP MCP server');
  const res = await fetch(bridge.server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(bridge.server.headers ?? {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  await res.text();
  return { status: res.status, sessionId: res.headers.get('mcp-session-id') };
}

async function sendUnixToolsList(socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buf = '';
    let phase: 'init' | 'list' = 'init';
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0' },
          },
        })}\n`,
      );
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (buf.includes('\n')) {
        const idx = buf.indexOf('\n');
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line === '') continue;
        const msg = JSON.parse(line) as { id?: number };
        if (phase === 'init' && msg.id === 1) {
          phase = 'list';
          socket.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
          );
          socket.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
          );
        } else if (phase === 'list' && msg.id === 2) {
          socket.end();
          resolve();
        }
      }
    });
  });
}

describe('worker warm retention and crash-resume MCP readiness (#8453)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  test('reclaims finished/archived sessions within 60s while preserving needs_input/waiting_merge indefinitely', async () => {
    const fake = createFakeClock();
    let finishedDisposed = 0;
    const finished = new OarWorkerLifecycle({
      sessionId: 'sess-finished',
      handle: {
        nativeSessionId: 'rt-finished',
        dispose: async () => {
          finishedDisposed += 1;
        },
      },
      keepaliveTtlMs: 5 * 60_000,
      clock: fake.clock,
    });
    let preservedDisposed = 0;
    const preserved = new OarWorkerLifecycle({
      sessionId: 'sess-waiting',
      handle: {
        nativeSessionId: 'rt-waiting',
        dispose: async () => {
          preservedDisposed += 1;
        },
      },
      keepaliveTtlMs: 5 * 60_000,
      clock: fake.clock,
    });

    finished.enterWarmIdle();
    finished.setWarmRetention('reclaim_promptly');
    preserved.enterWarmIdle();
    preserved.setWarmRetention('preserve');

    fake.advance(DEFAULT_FINISHED_KEEPALIVE_TTL_MS - 1);
    expect(finished.phase).toBe('warm_idle');
    expect(preserved.phase).toBe('warm_idle');

    fake.advance(1);
    await finished.whenSettled();
    expect(finished.phase).toBe('disposed');
    expect(finishedDisposed).toBe(1);

    fake.advance(60 * 60_000);
    expect(preserved.phase).toBe('warm_idle');
    expect(preservedDisposed).toBe(0);
  });

  test('forced crash/OOM resume verifies MCP tools/list readiness on both Unix and HTTP bridges', async () => {
    const httpBridge = await startHttpHostToolsBridge({ tools: [SAMPLE_TOOL] });
    closers.push(() => httpBridge.close());
    const socketDir = mkdtempSync(join(tmpdir(), 'cairn-mcp-8453-'));
    closers.push(async () => rmSync(socketDir, { recursive: true, force: true }));
    const unixBridge = await startHostToolsBridge({
      directory: socketDir,
      sessionId: 'sess-unix-8453',
      tools: [SAMPLE_TOOL],
    });
    closers.push(() => unixBridge.close());

    let httpReopens = 0;
    const httpSession = await ensureHostToolsReadyAfterOpen({
      readiness: httpBridge,
      openAttempt: async () => ({ id: 'rt-http-stale' }),
      reopenAttempt: async () => {
        httpReopens += 1;
        const init = await postHttpRpc(httpBridge, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0' },
          },
        });
        const headers: Record<string, string> =
          init.sessionId !== null ? { 'mcp-session-id': init.sessionId } : {};
        await postHttpRpc(
          httpBridge,
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          headers,
        );
        return { id: 'rt-http-ready' };
      },
      disposeSession: async () => {},
      onLifecyclePart: () => {},
    });
    expect(httpReopens).toBe(1);
    expect(httpSession.id).toBe('rt-http-ready');

    let unixReopens = 0;
    const unixReadiness = {
      resetOpenReadiness: () => unixBridge.resetOpenReadiness?.(),
      lastToolsListCompletedAt: () => unixBridge.lastToolsListCompletedAt?.() ?? null,
    };
    const unixSession = await ensureHostToolsReadyAfterOpen({
      readiness: unixReadiness,
      openAttempt: async () => ({ id: 'rt-unix-stale' }),
      reopenAttempt: async () => {
        unixReopens += 1;
        await sendUnixToolsList(unixBridge.socketPath);
        return { id: 'rt-unix-ready' };
      },
      disposeSession: async () => {},
      onLifecyclePart: () => {},
    });
    expect(unixReopens).toBe(1);
    expect(unixSession.id).toBe('rt-unix-ready');

    await expect(
      ensureHostToolsReadyAfterOpen({
        readiness: unixReadiness,
        openAttempt: async () => ({ id: 'rt-unix-fail-1' }),
        reopenAttempt: async () => ({ id: 'rt-unix-fail-2' }),
        disposeSession: async () => {},
        onLifecyclePart: () => {},
      }),
    ).rejects.toBeInstanceOf(HostToolsUnavailableError);
  });
});
