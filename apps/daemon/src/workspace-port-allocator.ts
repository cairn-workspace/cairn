import { createServer } from 'node:net';

export const DEFAULT_PORT_RANGE_START = 10_000;
export const DEFAULT_PORT_RANGE_END = 59_999;
export const DEFAULT_PORT_BLOCK_SIZE = 10;

export interface WorktreePortAllocation {
  readonly base: number;
  readonly end: number;
  readonly size: number;
}

export type PortAvailabilityProbe = (port: number) => Promise<boolean>;

export interface WorkspacePortAllocatorOptions {
  readonly rangeStart?: number;
  readonly rangeEnd?: number;
  readonly blockSize?: number;
  readonly isPortFree?: PortAvailabilityProbe;
}

const LISTEN_ADDRESSES = ['::', '0.0.0.0', '::1', '127.0.0.1'] as const;
const ADDRESS_MISSING = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL']);

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', (error: NodeJS.ErrnoException) =>
      resolve(ADDRESS_MISSING.has(error.code ?? '')),
    );
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen({ port, host, exclusive: true });
  });
}

export async function probeLocalPortFree(port: number): Promise<boolean> {
  for (const host of LISTEN_ADDRESSES) {
    if (!(await canListen(port, host))) return false;
  }
  return true;
}

export function worktreePortEnv(allocation: WorktreePortAllocation): {
  readonly PORT: string;
  readonly VITE_PORT: string;
  readonly CAIRN_PORT_BASE: string;
  readonly CAIRN_PORT_END: string;
  readonly CAIRN_PORT_RANGE: string;
} {
  const primaryPort = String(allocation.base);
  const vitePort = String(allocation.size >= 2 ? allocation.base + 1 : allocation.base);
  const endPort = String(allocation.end);
  return {
    PORT: primaryPort,
    VITE_PORT: vitePort,
    CAIRN_PORT_BASE: primaryPort,
    CAIRN_PORT_END: endPort,
    CAIRN_PORT_RANGE: `${primaryPort}-${endPort}`,
  };
}

export class WorkspacePortAllocator {
  private readonly rangeStart: number;
  private readonly rangeEnd: number;
  private readonly blockSize: number;
  private readonly slotCount: number;
  private readonly isPortFree: PortAvailabilityProbe;
  private readonly allocations = new Map<
    string,
    { readonly slot: number; readonly allocation: WorktreePortAllocation }
  >();
  private readonly inFlight = new Map<string, Promise<WorktreePortAllocation>>();
  private readonly reservedSlots = new Set<number>();
  private readonly generations = new Map<string, number>();
  private resetEpoch = 0;

  constructor(options: WorkspacePortAllocatorOptions = {}) {
    const rangeStart = options.rangeStart ?? DEFAULT_PORT_RANGE_START;
    const rangeEnd = options.rangeEnd ?? DEFAULT_PORT_RANGE_END;
    const blockSize = options.blockSize ?? DEFAULT_PORT_BLOCK_SIZE;
    if (!Number.isInteger(rangeStart) || rangeStart < 1024 || rangeStart > 65_535) {
      throw new RangeError(`WorkspacePortAllocator: invalid rangeStart ${rangeStart}`);
    }
    if (!Number.isInteger(rangeEnd) || rangeEnd < rangeStart || rangeEnd > 65_535) {
      throw new RangeError(`WorkspacePortAllocator: invalid rangeEnd ${rangeEnd}`);
    }
    if (!Number.isInteger(blockSize) || blockSize < 1) {
      throw new RangeError(`WorkspacePortAllocator: invalid blockSize ${blockSize}`);
    }
    const slotCount = Math.floor((rangeEnd - rangeStart + 1) / blockSize);
    if (slotCount < 1) {
      throw new RangeError(
        `WorkspacePortAllocator: range ${rangeStart}-${rangeEnd} cannot fit blockSize ${blockSize}`,
      );
    }
    this.rangeStart = rangeStart;
    this.rangeEnd = rangeEnd;
    this.blockSize = blockSize;
    this.slotCount = slotCount;
    this.isPortFree = options.isPortFree ?? probeLocalPortFree;
  }

  get activeCount(): number {
    return this.allocations.size;
  }

  get(key: string): WorktreePortAllocation | undefined {
    return this.allocations.get(key)?.allocation;
  }

  allocate(key: string): Promise<WorktreePortAllocation> {
    const existing = this.allocations.get(key);
    if (existing !== undefined) return Promise.resolve(existing.allocation);
    const pending = this.inFlight.get(key);
    if (pending !== undefined) return pending;

    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    const epoch = this.resetEpoch;

    const task = this.acquireSlot(key, generation, epoch).finally(() => {
      if (this.inFlight.get(key) === task) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, task);
    return task;
  }

  release(key: string): boolean {
    const nextGeneration = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, nextGeneration);
    this.inFlight.delete(key);
    const entry = this.allocations.get(key);
    if (entry === undefined) return false;
    this.allocations.delete(key);
    this.reservedSlots.delete(entry.slot);
    return true;
  }

  releaseAll(): void {
    this.resetEpoch += 1;
    for (const entry of this.allocations.values()) {
      this.reservedSlots.delete(entry.slot);
    }
    this.allocations.clear();
    this.inFlight.clear();
    this.generations.clear();
  }

  private isCancelled(key: string, generation: number, epoch: number): boolean {
    return this.resetEpoch !== epoch || this.generations.get(key) !== generation;
  }

  private async acquireSlot(
    key: string,
    generation: number,
    epoch: number,
  ): Promise<WorktreePortAllocation> {
    for (let slot = 0; slot < this.slotCount; slot += 1) {
      if (this.isCancelled(key, generation, epoch)) {
        throw new Error(`WorkspacePortAllocator: allocation for ${key} was released`);
      }
      if (this.reservedSlots.has(slot)) continue;
      this.reservedSlots.add(slot);
      const base = this.rangeStart + slot * this.blockSize;
      const end = base + this.blockSize - 1;
      let blockAvailable = true;
      try {
        for (let port = base; port <= end; port += 1) {
          const available = await this.isPortFree(port);
          if (this.isCancelled(key, generation, epoch)) {
            this.reservedSlots.delete(slot);
            throw new Error(`WorkspacePortAllocator: allocation for ${key} was released`);
          }
          if (!available) {
            blockAvailable = false;
            break;
          }
        }
      } catch (error) {
        this.reservedSlots.delete(slot);
        throw error;
      }
      if (!blockAvailable) {
        this.reservedSlots.delete(slot);
        continue;
      }
      const allocation: WorktreePortAllocation = { base, end, size: this.blockSize };
      this.allocations.set(key, { slot, allocation });
      return allocation;
    }
    throw new Error(
      `WorkspacePortAllocator: no free port block of size ${this.blockSize} in ${this.rangeStart}-${this.rangeEnd}`,
    );
  }
}
