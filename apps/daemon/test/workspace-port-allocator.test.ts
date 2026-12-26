import { createServer } from 'node:net';
import { describe, expect, test } from 'vitest';
import {
  WorkspacePortAllocator,
  type WorktreePortAllocation,
  worktreePortEnv,
} from '../src/workspace-port-allocator.js';

function rangesOverlap(a: WorktreePortAllocation, b: WorktreePortAllocation): boolean {
  return a.base <= b.end && b.base <= a.end;
}

describe('WorkspacePortAllocator', () => {
  test('allocates non-overlapping port ranges under concurrent allocation', async () => {
    const allocator = new WorkspacePortAllocator({
      rangeStart: 20_000,
      rangeEnd: 20_099,
      blockSize: 10,
      isPortFree: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return true;
      },
    });

    const allocations = await Promise.all([
      allocator.allocate('session-1'),
      allocator.allocate('session-2'),
      allocator.allocate('session-3'),
      allocator.allocate('session-4'),
    ]);

    expect(allocator.activeCount).toBe(4);
    for (let i = 0; i < allocations.length; i += 1) {
      const current = allocations[i]!;
      expect(current.end - current.base + 1).toBe(10);
      for (let j = i + 1; j < allocations.length; j += 1) {
        expect(rangesOverlap(current, allocations[j]!)).toBe(false);
      }
    }
  });

  test('returns the same allocation when called repeatedly for the same key', async () => {
    const allocator = new WorkspacePortAllocator({
      rangeStart: 21_000,
      rangeEnd: 21_029,
      blockSize: 10,
      isPortFree: async () => true,
    });

    const [first, second] = await Promise.all([
      allocator.allocate('session-same'),
      allocator.allocate('session-same'),
    ]);
    const third = await allocator.allocate('session-same');

    expect(first).toEqual(second);
    expect(third).toEqual(first);
    expect(allocator.activeCount).toBe(1);
  });

  test('releases slots and reuses them for subsequent worktrees', async () => {
    const allocator = new WorkspacePortAllocator({
      rangeStart: 22_000,
      rangeEnd: 22_029,
      blockSize: 10,
      isPortFree: async () => true,
    });

    const a = await allocator.allocate('session-a');
    const b = await allocator.allocate('session-b');
    expect(a.base).toBe(22_000);
    expect(b.base).toBe(22_010);

    expect(allocator.release('session-a')).toBe(true);
    expect(allocator.release('session-a')).toBe(false);
    expect(allocator.activeCount).toBe(1);

    const c = await allocator.allocate('session-c');
    expect(c.base).toBe(22_000);
    expect(c.end).toBe(22_009);
    expect(allocator.activeCount).toBe(2);

    allocator.releaseAll();
    expect(allocator.activeCount).toBe(0);
  });

  test('skips blocks whose ports are occupied on the host by a live listener', async () => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, 'localhost', () => resolve());
    });
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      server.close();
      throw new Error('expected numeric address');
    }
    const occupiedPort = addr.port;
    const blockSize = 4;
    const rangeStart = Math.max(10_000, occupiedPort - 1);
    const rangeEnd = rangeStart + blockSize * 6 - 1;

    try {
      const allocator = new WorkspacePortAllocator({
        rangeStart,
        rangeEnd,
        blockSize,
      });
      const allocation = await allocator.allocate('session-live-probe');
      expect(occupiedPort < allocation.base || occupiedPort > allocation.end).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('does not leak a slot when release happens while probing is in flight', async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const allocator = new WorkspacePortAllocator({
      rangeStart: 23_000,
      rangeEnd: 23_019,
      blockSize: 10,
      isPortFree: async () => {
        await probeGate;
        return true;
      },
    });

    const pending = allocator.allocate('session-aborted');
    await Promise.resolve();
    allocator.release('session-aborted');
    releaseProbe();

    await expect(pending).rejects.toThrow(/released/i);
    expect(allocator.activeCount).toBe(0);

    const next = await allocator.allocate('session-next');
    expect(next.base).toBe(23_000);
  });

  test('throws when no free port block remains in the configured range', async () => {
    const allocator = new WorkspacePortAllocator({
      rangeStart: 24_000,
      rangeEnd: 24_019,
      blockSize: 10,
      isPortFree: async () => true,
    });

    await allocator.allocate('s1');
    await allocator.allocate('s2');
    await expect(allocator.allocate('s3')).rejects.toThrow(/no free port block/i);
  });

  test('formats PORT, VITE_PORT, and CAIRN_PORT_* environment variables', () => {
    const env = worktreePortEnv({ base: 10_020, end: 10_029, size: 10 });
    expect(env).toEqual({
      PORT: '10020',
      VITE_PORT: '10021',
      CAIRN_PORT_BASE: '10020',
      CAIRN_PORT_END: '10029',
      CAIRN_PORT_RANGE: '10020-10029',
    });

    const singlePortEnv = worktreePortEnv({ base: 10_030, end: 10_030, size: 1 });
    expect(singlePortEnv.PORT).toBe('10030');
    expect(singlePortEnv.VITE_PORT).toBe('10030');
  });

  test.each(['::', '0.0.0.0', '127.0.0.1'])(
    'skips a port another program holds on %s',
    async (host) => {
      const holder = createServer();
      await new Promise<void>((resolve) => holder.listen({ port: 0, host }, resolve));
      const address = holder.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      try {
        const allocator = new WorkspacePortAllocator({
          rangeStart: port,
          rangeEnd: port,
          blockSize: 1,
        });
        await expect(allocator.allocate('session')).rejects.toThrow();
      } finally {
        await new Promise((resolve) => holder.close(resolve));
      }
    },
  );
});
