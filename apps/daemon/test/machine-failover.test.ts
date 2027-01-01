import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { MachineClient } from '../src/machine/client.js';
import { loadDaemonConfig } from '../src/machine/config.js';
import { loadMachineJson, saveMachineJson, statePaths } from '../src/machine/state.js';

describe('machine multi-endpoint failover', () => {
  test('fails over from unreachable primary tailscale URL to healthy LAN URL on me()', async () => {
    const primary = 'http://100.64.0.10:19799';
    const fallback = 'http://192.0.2.10:19787';
    const switched: string[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(primary)) {
        throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') });
      }
      if (url === `${fallback}/api/remote/descriptor`) {
        return new Response(JSON.stringify({ environmentId: 'env-1', version: 1 }), {
          status: 200,
        });
      }
      if (url === `${fallback}/api/machine/me`) {
        return new Response(
          JSON.stringify({
            id: 'm1',
            teamId: 't1',
            name: 'mac-mini',
            kind: 'remote',
            online: true,
            lastSeenAt: Date.now(),
            latestCliVersion: '0.1.0',
            enabledRuntimes: [],
            running: [],
            queued: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const client = new MachineClient({
      serverUrl: primary,
      fallbackServerUrls: [fallback],
      onServerUrlChange: (next) => switched.push(next),
      fetchImpl,
    });

    const me = await client.me();
    expect(me.id).toBe('m1');
    expect(client.serverUrl).toBe(fallback);
    expect(switched).toEqual([fallback]);
  });

  test('fails over on initial stream() connect when primary is unreachable', async () => {
    const primary = 'http://100.64.0.10:19799';
    const fallback = 'http://192.0.2.10:19787';
    const switched: string[] = [];
    let connected = false;
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(primary)) {
        throw new TypeError('fetch failed', { cause: new Error('ETIMEDOUT') });
      }
      if (url === `${fallback}/api/remote/descriptor`) {
        return new Response(JSON.stringify({ environmentId: 'env-1', version: 1 }), {
          status: 200,
        });
      }
      if (url.startsWith(`${fallback}/api/machine/stream`)) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"wake"}\n\n'));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const client = new MachineClient({
      serverUrl: primary,
      fallbackServerUrls: [fallback],
      onServerUrlChange: (next) => switched.push(next),
      fetchImpl,
    });

    const events: string[] = [];
    await client.stream(
      new AbortController().signal,
      (ev) => events.push(ev.type),
      () => {
        connected = true;
      },
    );
    expect(connected).toBe(true);
    expect(events).toEqual(['wake']);
    expect(client.serverUrl).toBe(fallback);
    expect(switched).toEqual([fallback]);
  });

  test('loadDaemonConfig preserves deduped fallbackServerUrls from machine.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-failover-cfg-'));
    try {
      const paths = statePaths(home);
      saveMachineJson(paths, {
        machineId: 'm1',
        token: 'a'.repeat(64),
        teamId: 't1',
        serverUrl: 'http://100.64.0.10:19787',
        fallbackServerUrls: [
          'http://100.64.0.10:19787/',
          'http://192.0.2.10:19787/',
          'http://192.0.2.10:19787',
        ],
      });
      const cfg = loadDaemonConfig({ home }, {});
      expect(cfg.serverUrl).toBe('http://100.64.0.10:19787');
      expect(cfg.fallbackServerUrls).toEqual(['http://192.0.2.10:19787']);
      expect(loadMachineJson(paths)?.fallbackServerUrls).toHaveLength(3);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
