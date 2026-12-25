import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { freemem } from 'node:os';

export interface ProbeAvailableMemoryOptions {
  readonly platform?: NodeJS.Platform;
  readonly readMeminfo?: () => string;
  readonly runVmStat?: () => string;
  readonly freememBytes?: () => number;
}

const BYTES_PER_MB = 1024 * 1024;
const LINUX_MEM_AVAILABLE_RE = /^MemAvailable:\s*(\d+)\s*kB$/m;
const DARWIN_PAGE_SIZE_RE = /page size of (\d+) bytes/i;

function parseDarwinPageCount(output: string, label: string): number {
  const match = new RegExp(`^${label}:\\s*(\\d+)\\.?$`, 'm').exec(output);
  if (match?.[1] === undefined) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseLinuxAvailableMemoryMb(meminfo: string): number | null {
  const match = LINUX_MEM_AVAILABLE_RE.exec(meminfo);
  if (match?.[1] === undefined) return null;
  const kb = Number.parseInt(match[1], 10);
  if (!Number.isFinite(kb) || kb < 0) return null;
  return Math.round(kb / 1024);
}

function parseDarwinAvailableMemoryMb(output: string): number | null {
  const pageSizeMatch = DARWIN_PAGE_SIZE_RE.exec(output);
  if (pageSizeMatch?.[1] === undefined) return null;
  const pageSize = Number.parseInt(pageSizeMatch[1], 10);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const free = parseDarwinPageCount(output, 'Pages free');
  const inactive = parseDarwinPageCount(output, 'Pages inactive');
  const speculative = parseDarwinPageCount(output, 'Pages speculative');
  const purgeable = parseDarwinPageCount(output, 'Pages purgeable');
  const totalPages = free + inactive + speculative + purgeable;
  if (totalPages <= 0) return null;
  return Math.round((totalPages * pageSize) / BYTES_PER_MB);
}

export function probeAvailableMemoryMb(options: ProbeAvailableMemoryOptions = {}): number {
  const platform = options.platform ?? process.platform;
  const freememBytes = options.freememBytes ?? freemem;
  if (platform === 'linux') {
    try {
      const readMeminfo = options.readMeminfo ?? (() => readFileSync('/proc/meminfo', 'utf8'));
      const parsed = parseLinuxAvailableMemoryMb(readMeminfo());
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
      const parsed = parseDarwinAvailableMemoryMb(runVmStat());
      if (parsed !== null) return parsed;
    } catch (err) {
      console.warn('[memory-probe] vm_stat probe failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return Math.max(0, Math.round(freememBytes() / BYTES_PER_MB));
}
