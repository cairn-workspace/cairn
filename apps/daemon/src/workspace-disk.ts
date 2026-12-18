import { statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { MachineWorkspaceDisk } from '@cairn/shared';

export const WORKSPACE_DISK_FLOOR_MB = 5 * 1024;

export function workspaceDiskFreeMb(dir: string): number | null {
  if (dir.trim() === '') return null;
  let current = resolve(dir);
  for (;;) {
    try {
      const st = statfsSync(current);
      return Math.max(0, Math.floor((st.bavail * st.bsize) / (1024 * 1024)));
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
  freeMb: () => number | null;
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
    const free = this.opts.freeMb();
    if (free === null) {
      this.state = { freeMb: 0, floorMb: this.floorMb, blocked: false, reclaimed: 0 };
      return this.current();
    }
    if (free >= this.floorMb) {
      this.state = { freeMb: free, floorMb: this.floorMb, blocked: false, reclaimed: 0 };
      return this.current();
    }
    let reclaimed = 0;
    try {
      reclaimed = await this.opts.reclaim();
    } catch {
      reclaimed = 0;
    }
    const after = this.opts.freeMb() ?? free;
    this.state = {
      freeMb: after,
      floorMb: this.floorMb,
      blocked: after < this.floorMb,
      reclaimed,
    };
    return this.current();
  }
}
