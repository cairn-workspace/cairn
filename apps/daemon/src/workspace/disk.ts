import { statfsSync, statSync } from 'node:fs';
import { dirname, posix, resolve, win32 } from 'node:path';
import type { MachineDiskLocation, MachineWorkspaceDisk } from '@cairn/shared';

export const WORKSPACE_DISK_FLOOR_MB = 5 * 1024;

export interface WorkspaceDiskReading {
  freeMb: number;
  location?: MachineDiskLocation;
}

const MAC_DATA_VOLUME = '/System/Volumes/Data';

function megabytes(bytes: number): number {
  return Math.max(0, Math.floor(bytes / (1024 * 1024)));
}

function deviceOf(path: string): number | undefined {
  try {
    return statSync(path).dev;
  } catch {
    return undefined;
  }
}

export function diskVolumeOf(
  existingPath: string,
  platform: NodeJS.Platform,
  devOf: (path: string) => number | undefined,
): string {
  if (platform === 'win32') {
    const root = win32.parse(existingPath).root.replace(/[\\/]+$/, '');
    return /^[a-z]:$/i.test(root) ? root.toUpperCase() : root;
  }
  const dev = devOf(existingPath);
  if (platform === 'darwin' && dev !== undefined && dev === devOf(MAC_DATA_VOLUME)) return '/';
  let mount = existingPath;
  for (;;) {
    const parent = posix.dirname(mount);
    if (parent === mount || devOf(parent) !== dev) return mount;
    mount = parent;
  }
}

export function workspaceDiskReading(dir: string): WorkspaceDiskReading | null {
  if (dir.trim() === '') return null;
  const path = resolve(dir);
  let current = path;
  for (;;) {
    try {
      const st = statfsSync(current);
      return {
        freeMb: megabytes(st.bavail * st.bsize),
        location: {
          volume: diskVolumeOf(current, process.platform, deviceOf),
          totalMb: megabytes(st.blocks * st.bsize),
          path,
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

export interface WorkspaceDiskGuardOpts {
  measure: () => WorkspaceDiskReading | null;
  reclaim: () => Promise<number>;
  floorMb?: number;
}

export class WorkspaceDiskGuard {
  private readonly floorMb: number;
  private state: MachineWorkspaceDisk;
  private failedSweeps = 0;

  constructor(private readonly opts: WorkspaceDiskGuardOpts) {
    this.floorMb = opts.floorMb ?? WORKSPACE_DISK_FLOOR_MB;
    this.state = { freeMb: 0, floorMb: this.floorMb, blocked: false, reclaimed: 0 };
  }

  current(): MachineWorkspaceDisk {
    const { reclaimFailures: _previous, ...base } = this.state;
    return this.failedSweeps > 0 ? { ...base, reclaimFailures: this.failedSweeps } : base;
  }

  recordSweep(ok: boolean): void {
    this.failedSweeps = ok ? 0 : this.failedSweeps + 1;
  }

  async check(): Promise<MachineWorkspaceDisk> {
    const reading = this.opts.measure();
    if (reading === null) {
      this.state = { freeMb: 0, floorMb: this.floorMb, blocked: false, reclaimed: 0 };
      return this.current();
    }
    if (reading.freeMb >= this.floorMb) {
      this.state = { ...this.disk(reading), blocked: false, reclaimed: 0 };
      return this.current();
    }
    let reclaimed = 0;
    try {
      reclaimed = await this.opts.reclaim();
    } catch {
      reclaimed = 0;
    }
    const after = this.opts.measure() ?? reading;
    this.state = {
      ...this.disk(after),
      blocked: after.freeMb < this.floorMb,
      reclaimed,
    };
    return this.current();
  }

  private disk(reading: WorkspaceDiskReading): Omit<MachineWorkspaceDisk, 'blocked' | 'reclaimed'> {
    return {
      freeMb: reading.freeMb,
      floorMb: this.floorMb,
      ...(reading.location !== undefined ? { location: reading.location } : {}),
    };
  }
}
