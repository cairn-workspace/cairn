import type {
  MachineAccountEntry,
  MachineAccountsCapabilities,
  MachineVendorAccounts,
} from '@cairn/shared';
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

  /**
   * Update a single cached account entry in place without calling `notifyChange`.
   * Used by passive live quota observation so it never triggers `markDirty()`.
   */
  patchAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    updater: (entry: MachineAccountEntry) => MachineAccountEntry,
  ): boolean {
    const existing = this.snapshots.get(vendor);
    if (existing === undefined) return false;
    const index = existing.accounts.findIndex((entry) => entry.id === accountId);
    if (index === -1) return false;
    const current = existing.accounts[index];
    if (current === undefined) return false;
    const next = updater(current);
    if (JSON.stringify(current) === JSON.stringify(next)) return false;
    const nextAccounts = existing.accounts.slice();
    nextAccounts[index] = next;
    this.snapshots.set(vendor, { ...existing, accounts: nextAccounts });
    return true;
  }

  upsertAccount(
    vendor: RunnerAccountVendor,
    entry: MachineAccountEntry,
    activeAccountId: string | null,
    canSignIn: boolean,
  ): void {
    const existing = this.snapshots.get(vendor);
    if (existing === undefined) {
      this.snapshots.set(vendor, { activeAccountId, accounts: [entry], canSignIn });
      return;
    }
    const index = existing.accounts.findIndex((item) => item.id === entry.id);
    const nextAccounts = existing.accounts.slice();
    if (index === -1) {
      nextAccounts.push(entry);
    } else {
      nextAccounts[index] = entry;
    }
    this.snapshots.set(vendor, { ...existing, accounts: nextAccounts });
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
