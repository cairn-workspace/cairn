import { z } from 'zod';

export const hostTransportKindSchema = z.enum(['lan', 'tailnet', 'ssh', 'relay', 'direct']);
export type HostTransportKind = z.infer<typeof hostTransportKindSchema>;

export const TRANSPORT_PRIORITY_ORDER: Record<HostTransportKind, number> = {
  lan: 0,
  tailnet: 1,
  ssh: 2,
  relay: 3,
  direct: 4,
};

export const hostTransportEndpointSchema = z.object({
  kind: hostTransportKindSchema,
  url: z.string().min(1),
  priority: z.number().int().nonnegative().optional(),
  enabled: z.boolean().optional(),
});
export type HostTransportEndpoint = z.infer<typeof hostTransportEndpointSchema>;

export function endpointPriority(ep: HostTransportEndpoint): number {
  return ep.priority ?? TRANSPORT_PRIORITY_ORDER[ep.kind];
}

export function compareEndpointPriority(
  a: HostTransportEndpoint,
  b: HostTransportEndpoint,
): number {
  return endpointPriority(a) - endpointPriority(b);
}

export interface TransportProbeResult {
  readonly ok: boolean;
  readonly latencyMs?: number;
  readonly error?: string;
}

export type TransportProbeFn = (
  endpoint: HostTransportEndpoint,
  signal: AbortSignal,
) => Promise<TransportProbeResult>;

export interface RaceTransportsOptions {
  /** Grace period to wait for higher-priority transports after a lower-priority one succeeds. */
  readonly preferHigherPriorityGraceMs?: number;
  /** Maximum total wait time for any transport to become reachable. */
  readonly timeoutMs?: number;
}

export interface TransportAttempt {
  readonly endpoint: HostTransportEndpoint;
  readonly ok: boolean;
  readonly latencyMs?: number;
  readonly error?: string;
}

export type RaceTransportsResult =
  | {
      readonly ok: true;
      readonly selected: HostTransportEndpoint;
      readonly latencyMs: number;
      readonly attempts: TransportAttempt[];
    }
  | {
      readonly ok: false;
      readonly selected?: undefined;
      readonly error: string;
      readonly attempts: TransportAttempt[];
    };

export async function raceTransports(
  endpoints: readonly HostTransportEndpoint[],
  probe: TransportProbeFn,
  options: RaceTransportsOptions = {},
): Promise<RaceTransportsResult> {
  const candidates = endpoints.filter((e) => e.enabled !== false).sort(compareEndpointPriority);
  if (candidates.length === 0) {
    return { ok: false, error: 'No enabled transport endpoints configured', attempts: [] };
  }
  const graceMs = options.preferHigherPriorityGraceMs ?? 150;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const controller = new AbortController();
  const attempts: TransportAttempt[] = [];
  const pending = new Set<number>(candidates.map((_, i) => i));
  let best: { idx: number; endpoint: HostTransportEndpoint; latencyMs: number } | null = null;

  return new Promise<RaceTransportsResult>((resolve) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: RaceTransportsResult) => {
      if (settled) return;
      settled = true;
      if (graceTimer !== null) clearTimeout(graceTimer);
      clearTimeout(overallTimer);
      controller.abort();
      resolve(result);
    };

    const overallTimer = setTimeout(() => {
      if (best !== null) {
        finish({ ok: true, selected: best.endpoint, latencyMs: best.latencyMs, attempts });
      } else {
        finish({ ok: false, error: 'All transport probes timed out', attempts });
      }
    }, timeoutMs);

    const hasHigherPriorityPending = (idx: number): boolean => {
      const target = candidates[idx];
      if (!target) return false;
      const targetPrio = endpointPriority(target);
      for (const pIdx of pending) {
        const candidate = candidates[pIdx];
        if (candidate && endpointPriority(candidate) < targetPrio) return true;
      }
      return false;
    };

    const checkDone = () => {
      if (settled) return;
      if (best !== null && !hasHigherPriorityPending(best.idx)) {
        finish({ ok: true, selected: best.endpoint, latencyMs: best.latencyMs, attempts });
        return;
      }
      if (pending.size === 0) {
        finish({ ok: false, error: 'No reachable transport endpoint', attempts });
      }
    };

    candidates.forEach((ep, idx) => {
      const started = Date.now();
      Promise.resolve()
        .then(() => probe(ep, controller.signal))
        .then(
          (res) => {
            pending.delete(idx);
            const latencyMs = res.latencyMs ?? Math.max(0, Date.now() - started);
            attempts.push({
              endpoint: ep,
              ok: res.ok,
              latencyMs,
              ...(res.error !== undefined ? { error: res.error } : {}),
            });
            if (res.ok) {
              if (
                best === null ||
                endpointPriority(ep) < endpointPriority(best.endpoint) ||
                (endpointPriority(ep) === endpointPriority(best.endpoint) &&
                  latencyMs < best.latencyMs)
              ) {
                best = { idx, endpoint: ep, latencyMs };
              }
              if (!hasHigherPriorityPending(best.idx)) {
                finish({ ok: true, selected: best.endpoint, latencyMs: best.latencyMs, attempts });
                return;
              }
              if (graceTimer === null) {
                graceTimer = setTimeout(() => {
                  if (best !== null) {
                    finish({
                      ok: true,
                      selected: best.endpoint,
                      latencyMs: best.latencyMs,
                      attempts,
                    });
                  }
                }, graceMs);
              }
            }
            checkDone();
          },
          (err) => {
            pending.delete(idx);
            attempts.push({
              endpoint: ep,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            checkDone();
          },
        );
    });
  });
}

export class TransportFailoverController {
  private readonly endpoints: readonly HostTransportEndpoint[];
  private readonly probe: TransportProbeFn;
  private readonly options: RaceTransportsOptions;
  private current: HostTransportEndpoint | null = null;

  constructor(
    endpoints: readonly HostTransportEndpoint[],
    probe: TransportProbeFn,
    options: RaceTransportsOptions = {},
  ) {
    this.endpoints = endpoints;
    this.probe = probe;
    this.options = options;
  }

  get activeEndpoint(): HostTransportEndpoint | null {
    return this.current;
  }

  async connect(): Promise<RaceTransportsResult> {
    const res = await raceTransports(this.endpoints, this.probe, this.options);
    this.current = res.ok ? res.selected : null;
    return res;
  }

  async handleNetworkTransition(): Promise<RaceTransportsResult> {
    return this.connect();
  }
}
