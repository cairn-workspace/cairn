import type { MachineAccountsCapabilities, MachineVendorAccounts } from '@cairn/shared';
import type { RunnerAccountVendor } from './types.js';

export class ProgressiveVendorCache {
  private readonly snapshots = new Map<RunnerAccountVendor, MachineVendorAccounts>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;

  constructor(private readonly notifyChange: () => void) {}

  beginSnapshot(): number {
    this.generation += 1;
    return this.generation;
  }

  endSnapshot(gen: number): void {
    if (this.generation === gen) {
      this.generation += 1;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  seed(vendor: RunnerAccountVendor, data: MachineVendorAccounts): void {
    if (this.snapshots.has(vendor)) return;
    this.snapshots.set(vendor, data);
  }

  record(vendor: RunnerAccountVendor, data: MachineVendorAccounts): void {
    const prev = this.snapshots.get(vendor);
    this.snapshots.set(vendor, data);
    if (JSON.stringify(prev) === JSON.stringify(data) || this.timer) return;
    const gen = this.generation;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.generation === gen) {
        this.notifyChange();
      }
    }, 80);
    this.timer.unref?.();
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const gen = this.beginSnapshot();
    try {
      return await fn();
    } finally {
      this.endSnapshot(gen);
    }
  }

  snapshot(): MachineAccountsCapabilities {
    return Object.fromEntries(this.snapshots) as MachineAccountsCapabilities;
  }
}
