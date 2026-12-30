import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectWithP2pFallback,
  DEFAULT_P2P_FALLBACK_BUDGET_MS,
  isStrict443WssRelayUrl,
  MAX_SUBSECOND_FALLBACK_MS,
  P2pRelaySessionController,
  p2pEndpointConfigSchema,
  RECOMMENDED_P2P_BACKEND,
} from '../src/protocol/e2ee-relay/p2p-fallback.js';
import {
  compareEndpointPriority,
  hostTransportKindSchema,
  TRANSPORT_PRIORITY_ORDER,
} from '../src/protocol/e2ee-relay/transport-race.js';

const BASE_CONFIG = {
  backend: 'iroh' as const,
  nodeId: 'iroh-node-7f9a2b3c4d5e6f70',
  directAddrs: ['203.0.113.10:51820', '[2001:db8::1]:51820'],
  relayUrl: 'wss://relay.cairn.example/v1/rooms/r1',
  alpn: 'cairn/e2ee/1',
};

describe('P2P UDP hole-punching and 443 E2EE relay fallback', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers p2p_udp in transport priority ahead of ssh and relay', () => {
    expect(hostTransportKindSchema.parse('p2p_udp')).toBe('p2p_udp');
    expect(TRANSPORT_PRIORITY_ORDER.lan).toBeLessThan(TRANSPORT_PRIORITY_ORDER.tailnet);
    expect(TRANSPORT_PRIORITY_ORDER.tailnet).toBeLessThan(TRANSPORT_PRIORITY_ORDER.p2p_udp);
    expect(TRANSPORT_PRIORITY_ORDER.p2p_udp).toBeLessThan(TRANSPORT_PRIORITY_ORDER.ssh);
    expect(TRANSPORT_PRIORITY_ORDER.ssh).toBeLessThan(TRANSPORT_PRIORITY_ORDER.relay);
    const sorted = [
      { kind: 'relay' as const, url: 'wss://relay.cairn.example/v1' },
      { kind: 'p2p_udp' as const, url: 'iroh://node-1' },
      { kind: 'lan' as const, url: 'http://192.168.1.2:8787' },
    ].sort(compareEndpointPriority);
    expect(sorted.map((e) => e.kind)).toEqual(['lan', 'p2p_udp', 'relay']);
  });

  it('validates strict 443 WSS relay URLs and endpoint configs', () => {
    expect(RECOMMENDED_P2P_BACKEND).toBe('iroh');
    expect(DEFAULT_P2P_FALLBACK_BUDGET_MS).toBeLessThan(1000);
    expect(MAX_SUBSECOND_FALLBACK_MS).toBeLessThan(1000);
    expect(isStrict443WssRelayUrl('wss://relay.cairn.example/v1')).toBe(true);
    expect(isStrict443WssRelayUrl('wss://relay.cairn.example:443/v1')).toBe(true);
    expect(isStrict443WssRelayUrl('wss://relay.cairn.example:8443/v1')).toBe(false);
    expect(isStrict443WssRelayUrl('ws://relay.cairn.example/v1')).toBe(false);
    expect(isStrict443WssRelayUrl('https://relay.cairn.example/v1')).toBe(false);
    expect(p2pEndpointConfigSchema.parse(BASE_CONFIG).backend).toBe('iroh');
    expect(() =>
      p2pEndpointConfigSchema.parse({ ...BASE_CONFIG, relayUrl: 'ws://insecure.example/v1' }),
    ).toThrow();
    expect(() =>
      p2pEndpointConfigSchema.parse({ ...BASE_CONFIG, relayUrl: 'wss://relay.example:8443/v1' }),
    ).toThrow();
  });

  it('selects direct P2P UDP when hole-punch succeeds within budget and aborts relay probe', async () => {
    let relayAborted = false;
    const result = await connectWithP2pFallback(
      BASE_CONFIG,
      {
        probeDirectP2p: async () => {
          await Promise.resolve();
          return { ok: true, latencyMs: 18, remoteAddr: '203.0.113.10:51820' };
        },
        probeRelay443: (_url, signal) =>
          new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                relayAborted = true;
                resolve({ ok: false, error: 'aborted' });
              },
              { once: true },
            );
          }),
      },
      { fallbackBudgetMs: 300, totalTimeoutMs: 800 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mode).toBe('p2p_udp');
    if (result.mode !== 'p2p_udp') return;
    expect(result.backend).toBe('iroh');
    expect(result.fallbackReason).toBeNull();
    expect(result.remoteAddr).toBe('203.0.113.10:51820');
    expect(relayAborted).toBe(true);
  });

  it('falls back to 443 WSS E2EE relay in under 1 second when UDP hole-punch stalls', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const pending = connectWithP2pFallback(
      BASE_CONFIG,
      {
        probeDirectP2p: (_cfg, signal) =>
          new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve({ ok: false, error: 'aborted' });
              },
              { once: true },
            );
          }),
        probeRelay443: async () => ({ ok: true, latencyMs: 28 }),
      },
      { fallbackBudgetMs: 120, totalTimeoutMs: 800 },
    );
    await vi.advanceTimersByTimeAsync(120);
    const result = await pending;
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mode).toBe('relay_443');
    expect(result.fallbackReason).toBe('p2p_timeout');
    expect(elapsed).toBeLessThan(950);
  });

  it('immediately short-circuits to 443 WSS relay for udp_blocked and symmetric NAT profiles', async () => {
    let directCalled = 0;
    for (const natProfile of ['udp_blocked', 'symmetric'] as const) {
      const result = await connectWithP2pFallback(
        BASE_CONFIG,
        {
          probeDirectP2p: async () => {
            directCalled += 1;
            return { ok: true, latencyMs: 10 };
          },
          probeRelay443: async () => ({ ok: true, latencyMs: 25 }),
        },
        { natProfile, fallbackBudgetMs: 400, totalTimeoutMs: 800 },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.mode).toBe('relay_443');
      expect(result.fallbackReason).toBe(
        natProfile === 'udp_blocked' ? 'udp_blocked' : 'symmetric_nat',
      );
    }
    expect(directCalled).toBe(0);
  });

  it('falls back immediately to 443 WSS relay when direct P2P errors out', async () => {
    const result = await connectWithP2pFallback(
      BASE_CONFIG,
      {
        probeDirectP2p: async () => {
          throw new Error('EPERM: UDP port blocked');
        },
        probeRelay443: async () => {
          await Promise.resolve();
          return { ok: true, latencyMs: 15 };
        },
      },
      { fallbackBudgetMs: 400, totalTimeoutMs: 800 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mode).toBe('relay_443');
    expect(result.fallbackReason).toBe('p2p_error');
  });

  it('handles mid-session direct drop failover to 443 relay and opportunistic P2P upgrade', async () => {
    let udpHealthy = true;
    const controller = new P2pRelaySessionController(
      BASE_CONFIG,
      {
        probeDirectP2p: async () => {
          if (!udpHealthy) return { ok: false, error: 'udp path lost' };
          return { ok: true, latencyMs: 12, remoteAddr: '203.0.113.10:51820' };
        },
        probeRelay443: async () => ({ ok: true, latencyMs: 32 }),
      },
      { fallbackBudgetMs: 150, totalTimeoutMs: 600 },
    );

    const initial = await controller.connect();
    expect(initial.ok && initial.mode).toBe('p2p_udp');
    expect(controller.activeMode).toBe('p2p_udp');

    udpHealthy = false;
    const failover = await controller.handleDirectDrop('udp_timeout');
    expect(failover.ok).toBe(true);
    if (!failover.ok) return;
    expect(failover.mode).toBe('relay_443');
    expect(failover.fallbackReason).toBe('udp_timeout');
    expect(controller.activeMode).toBe('relay_443');

    const failedUpgrade = await controller.attemptP2pUpgrade();
    expect(failedUpgrade.ok).toBe(false);
    expect(controller.activeMode).toBe('relay_443');

    udpHealthy = true;
    const upgraded = await controller.attemptP2pUpgrade();
    expect(upgraded.ok).toBe(true);
    expect(controller.activeMode).toBe('p2p_udp');
  });
});
