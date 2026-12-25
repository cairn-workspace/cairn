import { z } from 'zod';

export const RECOMMENDED_P2P_BACKEND = 'iroh' as const;
export const DEFAULT_P2P_FALLBACK_BUDGET_MS = 650;
export const MAX_SUBSECOND_FALLBACK_MS = 950;
export const DEFAULT_P2P_TOTAL_TIMEOUT_MS = 3_000;

export const p2pBackendSchema = z.enum(['iroh', 'webrtc_ice']);
export type P2pBackend = z.infer<typeof p2pBackendSchema>;

export const natProfileSchema = z.enum([
  'open',
  'full_cone',
  'restricted_cone',
  'symmetric',
  'udp_blocked',
  'unknown',
]);
export type NatProfile = z.infer<typeof natProfileSchema>;

export type P2pFallbackReason =
  | 'udp_blocked'
  | 'symmetric_nat'
  | 'p2p_timeout'
  | 'p2p_error'
  | 'udp_timeout';

export function isStrict443WssRelayUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'wss:') return false;
    return parsed.port === '' || parsed.port === '443';
  } catch {
    return false;
  }
}

export const p2pEndpointConfigSchema = z
  .object({
    backend: p2pBackendSchema.default(RECOMMENDED_P2P_BACKEND),
    nodeId: z.string().min(4).max(128),
    directAddrs: z.array(z.string().min(3).max(128)).max(32).default([]),
    relayUrl: z.string().url().refine(isStrict443WssRelayUrl, {
      message: 'relayUrl must use wss:// on port 443',
    }),
    alpn: z.string().min(1).max(64).default('cairn/e2ee/1'),
  })
  .strict();
export type P2pEndpointConfig = z.infer<typeof p2pEndpointConfigSchema>;

export interface DirectP2pProbeResult {
  readonly ok: boolean;
  readonly latencyMs?: number;
  readonly remoteAddr?: string;
  readonly error?: string;
}

export interface Relay443ProbeResult {
  readonly ok: boolean;
  readonly latencyMs?: number;
  readonly error?: string;
}

export interface P2pTransportAdapters {
  readonly probeDirectP2p: (
    config: P2pEndpointConfig,
    signal: AbortSignal,
  ) => Promise<DirectP2pProbeResult>;
  readonly probeRelay443: (relayUrl: string, signal: AbortSignal) => Promise<Relay443ProbeResult>;
}

export interface ConnectWithP2pFallbackOptions {
  readonly natProfile?: NatProfile;
  readonly fallbackBudgetMs?: number;
  readonly totalTimeoutMs?: number;
}

export type P2pConnectResult =
  | {
      readonly ok: true;
      readonly mode: 'p2p_udp';
      readonly backend: P2pBackend;
      readonly latencyMs: number;
      readonly elapsedMs: number;
      readonly remoteAddr?: string;
      readonly fallbackReason: null;
    }
  | {
      readonly ok: true;
      readonly mode: 'relay_443';
      readonly backend: P2pBackend;
      readonly relayUrl: string;
      readonly latencyMs: number;
      readonly elapsedMs: number;
      readonly fallbackReason: P2pFallbackReason;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly elapsedMs: number;
    };

function clampFallbackBudgetMs(rawMs: number | undefined): number {
  const candidate = rawMs ?? DEFAULT_P2P_FALLBACK_BUDGET_MS;
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return DEFAULT_P2P_FALLBACK_BUDGET_MS;
  }
  return Math.min(Math.floor(candidate), MAX_SUBSECOND_FALLBACK_MS);
}

async function connectRelayOnly(
  config: P2pEndpointConfig,
  adapters: P2pTransportAdapters,
  reason: P2pFallbackReason,
  timeoutMs: number,
  startedAt: number,
): Promise<P2pConnectResult> {
  const relayController = new AbortController();
  const timer = setTimeout(() => relayController.abort(), timeoutMs);
  try {
    const res = await adapters.probeRelay443(config.relayUrl, relayController.signal);
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      return {
        ok: false,
        error: res.error ?? '443 WSS E2EE relay unreachable',
        elapsedMs,
      };
    }
    return {
      ok: true,
      mode: 'relay_443',
      backend: config.backend,
      relayUrl: config.relayUrl,
      latencyMs: res.latencyMs ?? elapsedMs,
      elapsedMs,
      fallbackReason: reason,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function connectWithP2pFallback(
  rawConfig: z.input<typeof p2pEndpointConfigSchema>,
  adapters: P2pTransportAdapters,
  options: ConnectWithP2pFallbackOptions = {},
): Promise<P2pConnectResult> {
  const config = p2pEndpointConfigSchema.parse(rawConfig);
  const startedAt = Date.now();
  const natProfile = options.natProfile ?? 'unknown';
  const budgetMs = clampFallbackBudgetMs(options.fallbackBudgetMs);
  const totalTimeoutMs = Math.max(budgetMs, options.totalTimeoutMs ?? DEFAULT_P2P_TOTAL_TIMEOUT_MS);

  if (natProfile === 'udp_blocked') {
    return connectRelayOnly(config, adapters, 'udp_blocked', totalTimeoutMs, startedAt);
  }
  if (natProfile === 'symmetric') {
    return connectRelayOnly(config, adapters, 'symmetric_nat', totalTimeoutMs, startedAt);
  }

  const p2pController = new AbortController();
  const relayController = new AbortController();

  return new Promise<P2pConnectResult>((resolve) => {
    let settled = false;
    let p2pDone = false;
    let p2pTimedOut = false;
    let p2pFailedReason: P2pFallbackReason = 'p2p_error';
    let relayDone = false;
    let relaySuccess: { latencyMs: number } | null = null;
    let relayError: string | null = null;

    const finish = (result: P2pConnectResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(budgetTimer);
      clearTimeout(totalTimer);
      p2pController.abort();
      relayController.abort();
      resolve(result);
    };

    const tryFallbackToRelay = () => {
      if (settled) return;
      if (relaySuccess !== null) {
        finish({
          ok: true,
          mode: 'relay_443',
          backend: config.backend,
          relayUrl: config.relayUrl,
          latencyMs: relaySuccess.latencyMs,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          fallbackReason: p2pTimedOut ? 'p2p_timeout' : p2pFailedReason,
        });
        return;
      }
      if (relayDone) {
        finish({
          ok: false,
          error: relayError ?? 'Both P2P UDP and 443 WSS E2EE relay failed',
          elapsedMs: Math.max(0, Date.now() - startedAt),
        });
      }
    };

    const budgetTimer = setTimeout(() => {
      if (settled || p2pDone) return;
      p2pTimedOut = true;
      p2pDone = true;
      p2pController.abort();
      tryFallbackToRelay();
    }, budgetMs);

    const totalTimer = setTimeout(() => {
      if (settled) return;
      if (relaySuccess !== null) {
        tryFallbackToRelay();
        return;
      }
      finish({
        ok: false,
        error: 'P2P UDP and 443 WSS E2EE relay probes timed out',
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
    }, totalTimeoutMs);

    Promise.resolve()
      .then(() => adapters.probeDirectP2p(config, p2pController.signal))
      .then(
        (res) => {
          if (settled || p2pTimedOut) return;
          p2pDone = true;
          const elapsedMs = Math.max(0, Date.now() - startedAt);
          if (res.ok) {
            finish({
              ok: true,
              mode: 'p2p_udp',
              backend: config.backend,
              latencyMs: res.latencyMs ?? elapsedMs,
              elapsedMs,
              ...(res.remoteAddr !== undefined ? { remoteAddr: res.remoteAddr } : {}),
              fallbackReason: null,
            });
            return;
          }
          p2pFailedReason = 'p2p_error';
          tryFallbackToRelay();
        },
        () => {
          if (settled || p2pTimedOut) return;
          p2pDone = true;
          p2pFailedReason = 'p2p_error';
          tryFallbackToRelay();
        },
      );

    Promise.resolve()
      .then(() => adapters.probeRelay443(config.relayUrl, relayController.signal))
      .then(
        (res) => {
          relayDone = true;
          if (res.ok) {
            relaySuccess = {
              latencyMs: res.latencyMs ?? Math.max(0, Date.now() - startedAt),
            };
          } else {
            relayError = res.error ?? '443 WSS E2EE relay probe failed';
          }
          if (p2pDone) {
            tryFallbackToRelay();
          }
        },
        (err) => {
          relayDone = true;
          relayError = err instanceof Error ? err.message : String(err);
          if (p2pDone) {
            tryFallbackToRelay();
          }
        },
      );
  });
}

export class P2pRelaySessionController {
  private readonly config: P2pEndpointConfig;
  private readonly adapters: P2pTransportAdapters;
  private readonly options: ConnectWithP2pFallbackOptions;
  private mode: 'disconnected' | 'p2p_udp' | 'relay_443' = 'disconnected';
  private lastFallbackReason: P2pFallbackReason | null = null;

  constructor(
    rawConfig: z.input<typeof p2pEndpointConfigSchema>,
    adapters: P2pTransportAdapters,
    options: ConnectWithP2pFallbackOptions = {},
  ) {
    this.config = p2pEndpointConfigSchema.parse(rawConfig);
    this.adapters = adapters;
    this.options = options;
  }

  get activeMode(): 'disconnected' | 'p2p_udp' | 'relay_443' {
    return this.mode;
  }

  get fallbackReason(): P2pFallbackReason | null {
    return this.lastFallbackReason;
  }

  async connect(): Promise<P2pConnectResult> {
    const res = await connectWithP2pFallback(this.config, this.adapters, this.options);
    if (res.ok) {
      this.mode = res.mode;
      this.lastFallbackReason = res.fallbackReason;
    } else {
      this.mode = 'disconnected';
    }
    return res;
  }

  async handleDirectDrop(reason: P2pFallbackReason = 'udp_timeout'): Promise<P2pConnectResult> {
    const budgetMs = clampFallbackBudgetMs(this.options.fallbackBudgetMs);
    const res = await connectRelayOnly(this.config, this.adapters, reason, budgetMs, Date.now());
    if (res.ok) {
      this.mode = 'relay_443';
      this.lastFallbackReason = reason;
    }
    return res;
  }

  async attemptP2pUpgrade(): Promise<DirectP2pProbeResult> {
    const budgetMs = clampFallbackBudgetMs(this.options.fallbackBudgetMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    try {
      const res = await this.adapters.probeDirectP2p(this.config, controller.signal);
      if (res.ok) {
        this.mode = 'p2p_udp';
        this.lastFallbackReason = null;
      }
      return res;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
