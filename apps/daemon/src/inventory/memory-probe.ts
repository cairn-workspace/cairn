import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';

export interface ProbeAvailableMemoryOptions {
  readonly platform?: NodeJS.Platform;
  readonly readMeminfo?: () => string;
  readonly runVmStat?: () => string;
  readonly runMemoryPressureLevel?: () => string;
  readonly freememBytes?: () => number;
  readonly totalmemBytes?: () => number;
}

const BYTES_PER_MB = 1024 * 1024;
const LINUX_MEM_AVAILABLE_RE = /^MemAvailable:\s*(\d+)\s*kB$/im;
const DARWIN_PAGE_SIZE_RE = /page size of (\d+) bytes/i;
// When macOS VM compressor already holds >= 20% of physical RAM, start discounting
// inactive file-backed pages; at >= 35% (e.g. 7.6 GB on 16 GB), count zero inactive
// file cache because remaining file pages are active working set / thrashing swap.
const DARWIN_COMPRESSOR_DISCOUNT_START = 0.35;
const DARWIN_COMPRESSOR_DISCOUNT_ZERO = 0.6;
// XNU kern.memorystatus_vm_pressure_level values: 1=NORMAL, 2=WARN, 4=CRITICAL.
const DARWIN_PRESSURE_WARN = 2;
const DARWIN_PRESSURE_CRITICAL = 4;
const DARWIN_PRESSURE_WARN_CAP_RATIO = 0.18;
const DARWIN_PRESSURE_CRITICAL_CAP_RATIO = 0.04;

function parseDarwinPageCount(output: string, label: string): number | null {
  const match = new RegExp(`^${label}:\\s*(\\d+)\\.?$`, 'im').exec(output);
  if (match?.[1] === undefined) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseDarwinPressureLevel(output: string): number | null {
  const trimmed = output.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const level = Number.parseInt(trimmed, 10);
  return level === 1 || level === DARWIN_PRESSURE_WARN || level === DARWIN_PRESSURE_CRITICAL
    ? level
    : null;
}

export function parseLinuxAvailableMemoryBytes(meminfo: string): number | null {
  const match = LINUX_MEM_AVAILABLE_RE.exec(meminfo);
  if (match?.[1] === undefined) return null;
  const kb = Number.parseInt(match[1], 10);
  if (!Number.isFinite(kb) || kb < 0) return null;
  return kb * 1024;
}

export function parseDarwinAvailableMemoryBytes(
  output: string,
  options?: {
    readonly pressureLevel?: number | null;
    readonly totalMemoryBytes?: number;
  },
): number | null {
  const pageSizeMatch = DARWIN_PAGE_SIZE_RE.exec(output);
  if (pageSizeMatch?.[1] === undefined) return null;
  const pageSize = Number.parseInt(pageSizeMatch[1], 10);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const free = parseDarwinPageCount(output, 'Pages free');
  if (free === null) return null;
  const active = parseDarwinPageCount(output, 'Pages active') ?? 0;
  const inactive = parseDarwinPageCount(output, 'Pages inactive') ?? 0;
  const speculative = parseDarwinPageCount(output, 'Pages speculative') ?? 0;
  const throttled = parseDarwinPageCount(output, 'Pages throttled') ?? 0;
  const wired = parseDarwinPageCount(output, 'Pages wired down') ?? 0;
  const purgeable = parseDarwinPageCount(output, 'Pages purgeable') ?? 0;
  const fileBacked = parseDarwinPageCount(output, 'File-backed pages');
  const anonymous = parseDarwinPageCount(output, 'Anonymous pages');
  const compressor = parseDarwinPageCount(output, 'Pages occupied by compressor') ?? 0;

  // Never treat macOS Pages inactive in full as available: on XNU, Pages inactive
  // holds dirty anonymous pages awaiting compression/swap alongside clean file cache.
  const baseFreePages = free + speculative + purgeable;
  const trackedPages = free + speculative + active + inactive + throttled + wired + compressor;

  let reclaimableInactiveFilePages = 0;
  if (fileBacked !== null && inactive > 0) {
    const activeAndInactive = active + inactive;
    const rawInactiveFile =
      activeAndInactive > 0
        ? Math.min(inactive, Math.floor((fileBacked * inactive) / activeAndInactive))
        : 0;
    const compressorRatio = trackedPages > 0 ? compressor / trackedPages : 0;
    const compressorFactor =
      compressorRatio <= DARWIN_COMPRESSOR_DISCOUNT_START
        ? 1
        : compressorRatio >= DARWIN_COMPRESSOR_DISCOUNT_ZERO
          ? 0
          : (DARWIN_COMPRESSOR_DISCOUNT_ZERO - compressorRatio) /
            (DARWIN_COMPRESSOR_DISCOUNT_ZERO - DARWIN_COMPRESSOR_DISCOUNT_START);
    reclaimableInactiveFilePages = Math.floor(rawInactiveFile * compressorFactor);
  }

  let availablePages = baseFreePages + reclaimableInactiveFilePages;
  if (anonymous !== null && trackedPages > 0) {
    const committedPages = Math.max(0, anonymous - purgeable) + wired + compressor;
    const physicalHeadroom = Math.max(0, trackedPages - committedPages);
    availablePages = Math.min(availablePages, physicalHeadroom);
  }

  const pressureLevel = options?.pressureLevel ?? null;
  const totalBytes = options?.totalMemoryBytes ?? 0;
  if (pressureLevel === DARWIN_PRESSURE_CRITICAL) {
    availablePages = Math.min(availablePages, free + speculative);
    const bytes = availablePages * pageSize;
    const capBytes =
      Math.floor((totalBytes * DARWIN_PRESSURE_CRITICAL_CAP_RATIO) / BYTES_PER_MB) * BYTES_PER_MB;
    return totalBytes > 0 ? Math.min(bytes, capBytes) : bytes;
  }
  if (pressureLevel === DARWIN_PRESSURE_WARN) {
    availablePages = Math.min(
      availablePages,
      baseFreePages + Math.floor(reclaimableInactiveFilePages * 0.5),
    );
    const bytes = availablePages * pageSize;
    const capBytes =
      Math.floor((totalBytes * DARWIN_PRESSURE_WARN_CAP_RATIO) / BYTES_PER_MB) * BYTES_PER_MB;
    return totalBytes > 0 ? Math.min(bytes, capBytes) : bytes;
  }

  return availablePages * pageSize;
}

function readDarwinPressureLevel(options: ProbeAvailableMemoryOptions): number | null {
  if (options.runMemoryPressureLevel === undefined) {
    if (options.runVmStat !== undefined || process.platform !== 'darwin') return null;
  }
  try {
    const run =
      options.runMemoryPressureLevel ??
      (() =>
        execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], {
          encoding: 'utf8',
          timeout: 1_000,
        }));
    return parseDarwinPressureLevel(run());
  } catch {
    return null;
  }
}

export function probeAvailableMemoryBytes(options: ProbeAvailableMemoryOptions = {}): number {
  const platform = options.platform ?? process.platform;
  const freememBytes = options.freememBytes ?? freemem;
  if (platform === 'linux') {
    try {
      const readMeminfo = options.readMeminfo ?? (() => readFileSync('/proc/meminfo', 'utf8'));
      const parsed = parseLinuxAvailableMemoryBytes(readMeminfo());
      if (parsed !== null) return parsed;
    } catch (err) {
      console.warn('[memory-probe] /proc/meminfo probe failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (platform === 'darwin') {
    try {
      const runVmStat =
        options.runVmStat ??
        (() => execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 2_000 }));
      const pressureLevel = readDarwinPressureLevel(options);
      const totalMemoryBytes = (options.totalmemBytes ?? totalmem)();
      const parsed = parseDarwinAvailableMemoryBytes(runVmStat(), {
        pressureLevel,
        totalMemoryBytes,
      });
      if (parsed !== null) return parsed;
    } catch (err) {
      console.warn('[memory-probe] vm_stat probe failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return Math.max(0, freememBytes());
}

export function probeAvailableMemoryMb(options: ProbeAvailableMemoryOptions = {}): number {
  return Math.max(0, Math.round(probeAvailableMemoryBytes(options) / BYTES_PER_MB));
}

export type DarwinMemoryPressureLevel = 'normal' | 'warn' | 'critical';

export function probeDarwinMemoryPressureLevel(
  options: ProbeAvailableMemoryOptions = {},
): DarwinMemoryPressureLevel | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  const level = readDarwinPressureLevel(options);
  if (level === DARWIN_PRESSURE_CRITICAL) return 'critical';
  if (level === DARWIN_PRESSURE_WARN) return 'warn';
  if (level === 1) return 'normal';
  return null;
}
