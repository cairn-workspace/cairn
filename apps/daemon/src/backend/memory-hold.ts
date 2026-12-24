import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';

const MIB = 1024 * 1024;
const DEFAULT_POLL_MS = 15_000;
const MIN_POLL_MS = 500;
const AUTO_LOW_MIN_MIB = 512;
const AUTO_LOW_MAX_MIB = 2048;

export type MemoryPressureLevel = 'ok' | 'low' | 'critical';

export interface MemoryHoldThresholds {
  lowBytes: number;
  criticalBytes: number;
  pollMs: number;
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
  readMeminfo?: () => string;
  freemem?: () => number;
}

export function parseMacVmStat(stdout: string): number | null {
  const pageMatch = stdout.match(/page size of (\d+) bytes/i);
  if (!pageMatch) return null;
  const pageSize = Number.parseInt(pageMatch[1] ?? '', 10);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const parsePages = (label: string): number | null => {
    const match = stdout.match(new RegExp(`^Pages\\s+${label}:\\s+(\\d+)\\.?`, 'im'));
    if (!match) return null;
    const count = Number.parseInt(match[1] ?? '', 10);
    return Number.isFinite(count) && count >= 0 ? count : null;
  };
  const freePages = parsePages('free');
  if (freePages === null) return null;
  const inactivePages = parsePages('inactive') ?? 0;
  const speculativePages = parsePages('speculative') ?? 0;
  const purgeablePages = parsePages('purgeable') ?? 0;
  return (freePages + inactivePages + speculativePages + purgeablePages) * pageSize;
}

export function parseLinuxMemAvailable(meminfo: string): number | null {
  const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/im);
  if (!match) return null;
  const kb = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isFinite(kb) || kb < 0) return null;
  return kb * 1024;
}

export function readAvailableMemoryBytes(deps: MemoryProbeDeps = {}): number {
  const platform = deps.platform ?? process.platform;
  if (platform === 'darwin') {
    const result = deps.runVmStat
      ? deps.runVmStat()
      : spawnSync('vm_stat', [], { encoding: 'utf8', timeout: 2_000 });
    if (result.error == null && result.status === 0 && typeof result.stdout === 'string') {
      const parsed = parseMacVmStat(result.stdout);
      if (parsed !== null) return parsed;
    }
  } else if (platform === 'linux') {
    try {
      const content = deps.readMeminfo ? deps.readMeminfo() : readFileSync('/proc/meminfo', 'utf8');
      const parsed = parseLinuxMemAvailable(content);
      if (parsed !== null) return parsed;
    } catch (err) {
      console.warn('[memory-hold] failed to read Linux /proc/meminfo; falling back to freemem', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return (deps.freemem ?? freemem)();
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
  return { lowBytes, criticalBytes, pollMs };
}

export interface MemoryHoldOptions {
  releaseIdleSessions: () => Promise<number> | number;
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
    const { lowBytes, criticalBytes } = this.thresholds();
    const availableBytes = (this.opts.availableMemoryBytes ?? readAvailableMemoryBytes)();
    const level: MemoryPressureLevel =
      availableBytes <= criticalBytes ? 'critical' : availableBytes <= lowBytes ? 'low' : 'ok';
    let released = 0;
    if (level !== 'ok') {
      released = await this.opts.releaseIdleSessions();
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
