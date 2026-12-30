export type ProviderHealthState = 'healthy' | 'degraded' | 'open' | 'half_open';

export const DEGRADED_AFTER_FAILURES = 3;
export const OPEN_AFTER_FAILURES = 5;
export const HALF_OPEN_AFTER_MS = 30_000;
export const AUTH_COOLDOWN_MS = 10 * 60_000;
export const PROBE_LEASE_MS = 10 * 60_000;

interface Entry {
  failures: number;
  openedAt: number | null;
  probeAt: number | null;
  cooldownMs: number;
}

export class ProviderHealthTracker {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  state(providerId: string): ProviderHealthState {
    const e = this.entries.get(providerId);
    if (e === undefined) return 'healthy';
    if (e.openedAt !== null) {
      return this.now() - e.openedAt >= e.cooldownMs ? 'half_open' : 'open';
    }
    return e.failures >= DEGRADED_AFTER_FAILURES ? 'degraded' : 'healthy';
  }

  canAcquire(providerId: string): boolean {
    const state = this.state(providerId);
    if (state === 'open') return false;
    if (state !== 'half_open') return true;
    const probeAt = this.entries.get(providerId)?.probeAt;
    return probeAt == null || this.now() - probeAt >= PROBE_LEASE_MS;
  }

  tryAcquire(providerId: string): boolean {
    if (!this.canAcquire(providerId)) return false;
    const entry = this.entries.get(providerId);
    if (entry?.openedAt != null) entry.probeAt = this.now();
    return true;
  }

  recordFailure(providerId: string): void {
    const e = this.entries.get(providerId) ?? {
      failures: 0,
      openedAt: null,
      probeAt: null,
      cooldownMs: HALF_OPEN_AFTER_MS,
    };
    e.failures += 1;
    if (e.openedAt !== null || e.failures >= OPEN_AFTER_FAILURES) {
      e.openedAt = this.now();
      e.probeAt = null;
    }
    this.entries.set(providerId, e);
  }

  recordAuthFailure(providerId: string): void {
    const prev = this.entries.get(providerId);
    this.entries.set(providerId, {
      failures: Math.max((prev?.failures ?? 0) + 1, OPEN_AFTER_FAILURES),
      openedAt: this.now(),
      probeAt: null,
      cooldownMs: AUTH_COOLDOWN_MS,
    });
  }

  releaseProbe(providerId: string): void {
    const e = this.entries.get(providerId);
    if (e !== undefined) e.probeAt = null;
  }

  recordSuccess(providerId: string): void {
    this.entries.delete(providerId);
  }

  reset(): void {
    this.entries.clear();
  }
}

export const providerHealth = new ProviderHealthTracker();
