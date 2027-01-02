import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OWN_BROWSER_TOOL } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOwnBrowserProber,
  type OwnBrowserWsLike,
  parseBrowserListStatus,
  readPidScopedLogTail,
  redactOwnBrowserToken,
} from '../src/machine/tools/own-browser.js';
import { createMachineToolService } from '../src/machine/tools/service.js';

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-own-browser-test-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, '.browsermcp'), { recursive: true });
  return dir;
}

function makeMockWs(
  replyText: string,
  isError = false,
): {
  readonly factory: (url: string) => OwnBrowserWsLike;
  readonly urls: string[];
  readonly sent: string[];
} {
  const urls: string[] = [];
  const sent: string[] = [];
  const factory = (url: string): OwnBrowserWsLike => {
    urls.push(url);
    const ws: OwnBrowserWsLike = {
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: string) {
        sent.push(data);
        const msg = JSON.parse(data) as Record<string, unknown>;
        if (msg.type === 'hello') {
          queueMicrotask(() => {
            ws.onmessage?.({
              data: JSON.stringify({ type: 'welcome', protocol: 1, version: '2.5.0' }),
            });
          });
        } else if (msg.id === 1) {
          queueMicrotask(() => {
            ws.onmessage?.({
              data: JSON.stringify({
                id: 1,
                result: { isError, content: [{ type: 'text', text: replyText }] },
              }),
            });
          });
        }
      },
      close() {},
    };
    queueMicrotask(() => ws.onopen?.({}));
    return ws;
  };
  return { factory, urls, sent };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('own-browser passive & authoritative probe', () => {
  it('returns not_installed when daemon.json is absent', async () => {
    const home = makeHome();
    const prober = createOwnBrowserProber({ homeDir: home, now: () => 1000 });
    expect(await prober.probe()).toEqual({ state: 'not_installed', checkedAt: 1000 });
  });

  it('distinguishes PID-scoped connected, disconnected, pairing, and unknown in daemon.log', () => {
    const home = makeHome();
    const logPath = join(home, '.browsermcp', 'daemon.log');
    writeFileSync(
      logPath,
      [
        '2027-01-01T10:00:00Z [999] Extension 2.2.3 connected from Chrome 159 as b1',
        '2027-01-01T10:01:00Z [1234] Extension disconnected from b2 (1001)',
      ].join('\n'),
    );
    expect(readPidScopedLogTail(logPath, 1234).hint).toBe('disconnected');
    expect(readPidScopedLogTail(logPath, 999).hint).toBe('connected');
    expect(readPidScopedLogTail(logPath, 5555).hint).toBe('unknown');

    writeFileSync(
      logPath,
      '2027-01-01T10:02:00Z [1234] Extension 2.2.3 connected from Chrome 159 as b2 (protocol 1, pairing pending)\n',
    );
    expect(readPidScopedLogTail(logPath, 1234).hint).toBe('pairing');
  });

  it('caches authoritative WS probe by passive fingerprint and bypasses cache on force', async () => {
    const home = makeHome();
    writeFileSync(
      join(home, '.browsermcp', 'daemon.json'),
      JSON.stringify({ port: 9010, pid: 34605, version: '2.5.0', token: 'secret-tok-123' }),
    );
    writeFileSync(
      join(home, '.browsermcp', 'daemon.log'),
      '2027-01-01T15:56:09Z [34605] Extension 2.2.3 connected from Chrome 159 as b2\n',
    );
    const mockWs = makeMockWs(
      '✓ browser list\n  b1 "Chrome" — disconnected\n* b2 "Chrome 2" — 1 tab',
    );
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ product: 'browsermcp', version: '2.5.0', pid: 34605 }), {
        status: 200,
      });

    const prober = createOwnBrowserProber({
      homeDir: home,
      fetchImpl,
      createWebSocket: mockWs.factory,
      now: () => 2000,
    });

    expect(await prober.probe()).toEqual({ state: 'connected', checkedAt: 2000 });
    expect(mockWs.urls).toHaveLength(1);
    expect(await prober.probe()).toEqual({ state: 'connected', checkedAt: 2000 });
    expect(mockWs.urls).toHaveLength(1);
    expect(await prober.probe({ force: true })).toEqual({ state: 'connected', checkedAt: 2000 });
    expect(mockWs.urls).toHaveLength(2);
  });

  it('parses paused and pairing statuses with 6-digit code', () => {
    expect(parseBrowserListStatus('✓ browser list\n* b1 "Chrome" — 2 tabs, paused', 10)).toEqual({
      state: 'paused',
      checkedAt: 10,
    });
    expect(parseBrowserListStatus('Waiting for Allow in its popup (code 482 913)', 11)).toEqual({
      state: 'pairing',
      pairingCode: '482 913',
      checkedAt: 11,
    });
  });

  it('executes user_computer_browser on MachineToolService with setup guidance and token redaction', async () => {
    const home = makeHome();
    writeFileSync(
      join(home, '.browsermcp', 'daemon.json'),
      JSON.stringify({ port: 9010, pid: 34605, version: '2.5.0', token: 'super-secret-xyz' }),
    );
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ product: 'browsermcp', version: '2.5.0', pid: 34605 }), {
        status: 200,
      });
    const pausedWs = makeMockWs(
      'The user paused Browser MCP. Ask them to click Resume in its popup (token=super-secret-xyz)',
      true,
    );
    const ownBrowser = createOwnBrowserProber({
      homeDir: home,
      fetchImpl,
      createWebSocket: pausedWs.factory,
    });
    const service = createMachineToolService({
      serverUrl: 'http://127.0.0.1:3000',
      profilesRoot: home,
      resolveInstall: () => ({ install: null, unavailableReason: 'not needed' }),
      resolveDesktop: () => ({ binary: null, platform: 'linux', unavailableReason: 'not needed' }),
      ownBrowser,
    });

    expect(service.list().some((tool) => tool.name === OWN_BROWSER_TOOL)).toBe(true);
    const outcome = await service.call(
      OWN_BROWSER_TOOL,
      { commands: 'tab list' },
      { scopeKey: 's1', signal: AbortSignal.timeout(5000) },
    );
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.text).toContain('[own-browser-setup: paused]');
      expect(outcome.text).not.toContain('super-secret-xyz');
    }
    expect(
      redactOwnBrowserToken(
        'ws://127.0.0.1:9010/client?token=super-secret-xyz',
        'super-secret-xyz',
      ),
    ).not.toContain('super-secret-xyz');
  });
});
