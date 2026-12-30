import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectWithP2pFallback,
  MAX_SUBSECOND_FALLBACK_MS,
  type NatProfile,
  type P2pFallbackReason,
  P2pRelaySessionController,
} from '../src/protocol/e2ee-relay/p2p-fallback.js';

const BASE_CONFIG = {
  backend: 'iroh' as const,
  nodeId: 'iroh-node-property-seed',
  directAddrs: ['203.0.113.10:51820'],
  relayUrl: 'wss://relay.cairn.example/v1/rooms/fuzz',
  alpn: 'cairn/e2ee/1',
};

const NAT_PROFILES: readonly NatProfile[] = [
  'open',
  'full_cone',
  'restricted_cone',
  'symmetric',
  'udp_blocked',
  'unknown',
];

const FALLBACK_REASONS = new Set<P2pFallbackReason>([
  'udp_blocked',
  'symmetric_nat',
  'p2p_timeout',
  'p2p_error',
  'udp_timeout',
]);

const VALID_MODES = new Set(['disconnected', 'p2p_udp', 'relay_443']);

const BUDGET_SAMPLES = [
  undefined,
  -50,
  0,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  40,
  250,
  950,
  5_000,
];

type ProbeBehavior = 'ok' | 'fail' | 'throw' | 'stall';
const PROBE_BEHAVIORS: readonly ProbeBehavior[] = ['ok', 'fail', 'throw', 'stall'];

function createSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

function runProbe<T extends { ok: boolean }>(
  behavior: ProbeBehavior,
  okResult: T,
  failResult: T,
  signal: AbortSignal,
): Promise<T> {
  if (behavior === 'ok') return Promise.resolve(okResult);
  if (behavior === 'fail') return Promise.resolve(failResult);
  if (behavior === 'throw') return Promise.reject(new Error('injected probe error'));
  return new Promise<T>((resolve) => {
    signal.addEventListener('abort', () => resolve(failResult), { once: true });
  });
}

describe('P2pRelaySessionController deterministic property/fuzz tests', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('preserves FSM invariants and sub-second fallback budget across 120 random sequences', async () => {
    vi.useFakeTimers();
    const rng = createSeededPrng(0x6831f531);

    for (let seq = 0; seq < 120; seq += 1) {
      const natProfile = pick(rng, NAT_PROFILES);
      const fallbackBudgetMs = pick(rng, BUDGET_SAMPLES);
      let directBehavior: ProbeBehavior = 'ok';
      let relayBehavior: ProbeBehavior = 'ok';
      let directCalls = 0;

      const controller = new P2pRelaySessionController(
        BASE_CONFIG,
        {
          probeDirectP2p: (_cfg, signal) => {
            directCalls += 1;
            return runProbe(
              directBehavior,
              { ok: true, latencyMs: 12, remoteAddr: '203.0.113.10:51820' },
              { ok: false, error: 'direct failed' },
              signal,
            );
          },
          probeRelay443: (_url, signal) =>
            runProbe(
              relayBehavior,
              { ok: true, latencyMs: 24 },
              { ok: false, error: 'relay failed' },
              signal,
            ),
        },
        {
          natProfile,
          ...(fallbackBudgetMs !== undefined ? { fallbackBudgetMs } : {}),
          totalTimeoutMs: 1_500,
        },
      );

      expect(VALID_MODES.has(controller.activeMode)).toBe(true);
      expect(controller.activeMode).toBe('disconnected');

      const steps = 4 + Math.floor(rng() * 5);
      for (let step = 0; step < steps; step += 1) {
        directBehavior = pick(rng, PROBE_BEHAVIORS);
        relayBehavior = pick(rng, PROBE_BEHAVIORS);
        const event = pick(rng, ['connect', 'drop', 'upgrade'] as const);
        const prevMode = controller.activeMode;
        const callsBefore = directCalls;
        const started = Date.now();

        const pending =
          event === 'connect'
            ? controller.connect()
            : event === 'drop'
              ? controller.handleDirectDrop(pick(rng, ['udp_timeout', 'p2p_error'] as const))
              : controller.attemptP2pUpgrade();

        await vi.advanceTimersByTimeAsync(2_000);
        const result = await pending;
        const elapsed = Date.now() - started;

        expect(VALID_MODES.has(controller.activeMode)).toBe(true);

        if (event === 'connect') {
          const connectRes = result as Awaited<ReturnType<typeof controller.connect>>;
          if (natProfile === 'udp_blocked' || natProfile === 'symmetric') {
            expect(directCalls).toBe(callsBefore);
          }
          if (connectRes.ok) {
            expect(controller.activeMode).toBe(connectRes.mode);
            if (connectRes.mode === 'p2p_udp') {
              expect(connectRes.fallbackReason).toBeNull();
              expect(controller.fallbackReason).toBeNull();
            } else {
              expect(FALLBACK_REASONS.has(connectRes.fallbackReason)).toBe(true);
              expect(controller.fallbackReason).toBe(connectRes.fallbackReason);
              if (relayBehavior === 'ok' && directBehavior === 'stall') {
                expect(connectRes.elapsedMs).toBeLessThanOrEqual(MAX_SUBSECOND_FALLBACK_MS);
                expect(elapsed).toBeLessThanOrEqual(MAX_SUBSECOND_FALLBACK_MS + 1_100);
              }
            }
          } else {
            expect(controller.activeMode).toBe('disconnected');
          }
        } else if (event === 'drop') {
          const dropRes = result as Awaited<ReturnType<typeof controller.handleDirectDrop>>;
          if (dropRes.ok) {
            expect(dropRes.mode).toBe('relay_443');
            expect(controller.activeMode).toBe('relay_443');
            expect(dropRes.elapsedMs).toBeLessThanOrEqual(MAX_SUBSECOND_FALLBACK_MS);
          } else {
            expect(controller.activeMode).toBe(prevMode);
          }
        } else {
          if (result.ok) {
            expect(controller.activeMode).toBe('p2p_udp');
            expect(controller.fallbackReason).toBeNull();
          } else {
            expect(controller.activeMode).toBe(prevMode);
          }
        }
      }
    }

    const directStallRelayOk = connectWithP2pFallback(
      BASE_CONFIG,
      {
        probeDirectP2p: (_cfg, signal) => runProbe('stall', { ok: true }, { ok: false }, signal),
        probeRelay443: async () => ({ ok: true, latencyMs: 20 }),
      },
      { fallbackBudgetMs: 999_999, totalTimeoutMs: 5_000 },
    );
    await vi.advanceTimersByTimeAsync(MAX_SUBSECOND_FALLBACK_MS);
    const clamped = await directStallRelayOk;
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      expect(clamped.mode).toBe('relay_443');
      expect(clamped.elapsedMs).toBeLessThanOrEqual(MAX_SUBSECOND_FALLBACK_MS);
    }
  });
});
