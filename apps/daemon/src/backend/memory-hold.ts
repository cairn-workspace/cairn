import { freemem, totalmem } from 'node:os';
import {
  type DarwinMemoryPressureLevel,
  parseDarwinAvailableMemoryBytes,
  parseLinuxAvailableMemoryBytes,
  probeAvailableMemoryBytes,
} from '../inventory/memory-probe.js';

const MIB = 1024 * 1024;
const DEFAULT_POLL_MS = 15_000;
const MIN_POLL_MS = 500;
const AUTO_LOW_MIN_MIB = 512;
const AUTO_LOW_MAX_MIB = 2048;
const DEFAULT_IDLE_EVICT_TTL_MS = 10 * 60_000;

export type MemoryPressureLevel = 'ok' | 'low' | 'critical';

export interface MemoryHoldThresholds {
  lowBytes: number;
  criticalBytes: number;
  pollMs: number;
  idleTtlMs: number;
}

export interface MemoryHoldCheckOutcome {
  level: MemoryPressureLevel;
  availableBytes: number;
  lowBytes: number;
  criticalBytes: number;
  released: number;
}

export interface MemoryProbeDeps {
  platform?: NodeJS.Platform;
  runVmStat?: () => { status: number | null; stdout: string; error?: unknown };
  runMemoryPressureLevel?: () => string;
  readMeminfo?: () => string;
  freemem?: () => number;
  totalmem?: () => number;
}

export function parseMacVmStat(stdout: string): number | null {
  return parseDarwinAvailableMemoryBytes(stdout);
}

export function parseLinuxMemAvailable(meminfo: string): number | null {
  return parseLinuxAvailableMemoryBytes(meminfo);
}

export function readAvailableMemoryBytes(deps: MemoryProbeDeps = {}): number {
  const platform = deps.platform ?? process.platform;
  if (platform === 'darwin' && deps.runVmStat !== undefined) {
    const result = deps.runVmStat();
    if (result.error == null && result.status === 0 && typeof result.stdout === 'string') {
      const parsed =
        deps.runMemoryPressureLevel !== undefined
          ? probeAvailableMemoryBytes({
              platform: 'darwin',
              runVmStat: () => result.stdout,
              runMemoryPressureLevel: deps.runMemoryPressureLevel,
              freememBytes: deps.freemem ?? freemem,
              ...(deps.totalmem !== undefined ? { totalmemBytes: deps.totalmem } : {}),
            })
          : parseMacVmStat(result.stdout);
      if (parsed !== null) return parsed;
    }
    return (deps.freemem ?? freemem)();
  }
  if (platform === 'linux' && deps.readMeminfo !== undefined) {
    try {
      const parsed = parseLinuxMemAvailable(deps.readMeminfo());
      if (parsed !== null) return parsed;
    } catch (err) {
      console.warn('[memory-hold] failed to read Linux /proc/meminfo; falling back to freemem', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return (deps.freemem ?? freemem)();
  }
  return probeAvailableMemoryBytes({
    platform,
    ...(deps.runMemoryPressureLevel !== undefined
      ? { runMemoryPressureLevel: deps.runMemoryPressureLevel }
      : {}),
    freememBytes: deps.freemem ?? freemem,
    ...(deps.totalmem !== undefined ? { totalmemBytes: deps.totalmem } : {}),
  });
}

export function resolveMemoryHoldThresholds(
  env: Record<string, string | undefined> = process.env,
  totalBytes: number = totalmem(),
): MemoryHoldThresholds {
  const minFreeMbRaw = env.CAIRN_MEMORY_HOLD_MIN_FREE_MB?.trim();
  let lowBytes: number;
  if (minFreeMbRaw !== undefined && minFreeMbRaw !== '') {
    const parsedMb = Number(minFreeMbRaw);
    lowBytes =
      Number.isFinite(parsedMb) && parsedMb > 0
        ? Math.round(parsedMb * MIB)
        : AUTO_LOW_MIN_MIB * MIB;
  } else {
    const autoLow = Math.round(totalBytes * 0.12);
    lowBytes = Math.min(AUTO_LOW_MAX_MIB * MIB, Math.max(AUTO_LOW_MIN_MIB * MIB, autoLow));
  }
  const criticalBytes = Math.max(1, Math.floor(lowBytes * 0.5));
  const pollRaw = env.CAIRN_MEMORY_HOLD_POLL_MS?.trim();
  const parsedPoll = pollRaw ? Number(pollRaw) : Number.NaN;
  const pollMs =
    Number.isFinite(parsedPoll) && parsedPoll >= MIN_POLL_MS
      ? Math.floor(parsedPoll)
      : DEFAULT_POLL_MS;
  const idleTtlRaw = env.CAIRN_WORKER_IDLE_TTL_MS?.trim();
  const parsedIdleTtl =
    idleTtlRaw !== undefined && idleTtlRaw !== '' ? Number(idleTtlRaw) : Number.NaN;
  const idleTtlMs =
    Number.isFinite(parsedIdleTtl) && parsedIdleTtl >= 0
      ? Math.floor(parsedIdleTtl)
      : DEFAULT_IDLE_EVICT_TTL_MS;
  return { lowBytes, criticalBytes, pollMs, idleTtlMs };
}

export interface MemoryHoldOptions {
  releaseIdleSessions: () => Promise<number> | number;
  releaseCriticalIdleSessions?: () => Promise<number> | number;
  releaseExpiredIdleSessions?: (maxIdleMs: number) => Promise<number> | number;
  darwinPressureLevel?: () => DarwinMemoryPressureLevel | null;
  env?: Record<string, string | undefined>;
  availableMemoryBytes?: () => number;
  totalMemoryBytes?: () => number;
  onPressure?: (outcome: MemoryHoldCheckOutcome) => void;
}

export class MemoryHold {
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<MemoryHoldCheckOutcome> | null = null;

  constructor(private readonly opts: MemoryHoldOptions) {}

  start(): void {
    if (this.timer !== null) return;
    const { pollMs } = this.thresholds();
    this.timer = setInterval(() => {
      void this.checkOnce().catch(() => {});
    }, pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  thresholds(): MemoryHoldThresholds {
    return resolveMemoryHoldThresholds(
      this.opts.env ?? process.env,
      (this.opts.totalMemoryBytes ?? totalmem)(),
    );
  }

  checkOnce(): Promise<MemoryHoldCheckOutcome> {
    if (this.inFlight !== null) return this.inFlight;
    const run = this.runCheck().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async runCheck(): Promise<MemoryHoldCheckOutcome> {
    const { lowBytes, criticalBytes, idleTtlMs } = this.thresholds();
    const availableBytes = (this.opts.availableMemoryBytes ?? readAvailableMemoryBytes)();
    const darwinPressure = this.opts.darwinPressureLevel?.() ?? null;
    const level: MemoryPressureLevel =
      availableBytes <= criticalBytes || darwinPressure === 'critical'
        ? 'critical'
        : availableBytes <= lowBytes || darwinPressure === 'warn'
          ? 'low'
          : 'ok';
    let released = 0;
    if (level === 'critical') {
      released = await (this.opts.releaseCriticalIdleSessions ?? this.opts.releaseIdleSessions)();
    } else if (level === 'low') {
      released = await this.opts.releaseIdleSessions();
    } else if (idleTtlMs > 0 && this.opts.releaseExpiredIdleSessions !== undefined) {
      released = await this.opts.releaseExpiredIdleSessions(idleTtlMs);
    }
    const outcome: MemoryHoldCheckOutcome = {
      level,
      availableBytes,
      lowBytes,
      criticalBytes,
      released,
    };
    if (level !== 'ok' && (released > 0 || level === 'critical')) {
      this.opts.onPressure?.(outcome);
    }
    return outcome;
  }
}
