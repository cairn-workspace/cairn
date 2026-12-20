import { describe, expect, test } from 'vitest';
import { WorkspaceDiskGuard } from '../src/workspace-disk.js';

function fakeFree(values: number[]) {
  let index = 0;
  return () => ({ freeMb: values[Math.min(index++, values.length - 1)] as number });
}

describe('the Runner disk floor', () => {
  test('below the floor it asks for reclamation once, and stays blocked when that does not free enough', async () => {
    const reclaimCalls: number[] = [];
    const guard = new WorkspaceDiskGuard({
      measure: fakeFree([1024, 1024]),
      floorMb: 5120,
      reclaim: async () => {
        reclaimCalls.push(1);
        return 0;
      },
    });

    const state = await guard.check();

    expect(reclaimCalls).toHaveLength(1);
    expect(state).toEqual({ freeMb: 1024, floorMb: 5120, blocked: true, reclaimed: 0 });
    expect(guard.current()).toEqual(state);
  });

  test('reclaiming finished workspaces above the floor unblocks it, and no reclaim runs when space is fine', async () => {
    const reclaimCalls: string[] = [];
    const recovering = new WorkspaceDiskGuard({
      measure: fakeFree([2048, 8192]),
      floorMb: 5120,
      reclaim: async () => {
        reclaimCalls.push('recovering');
        return 2;
      },
    });
    const calm = new WorkspaceDiskGuard({
      measure: () => ({ freeMb: 20_000 }),
      floorMb: 5120,
      reclaim: async () => {
        reclaimCalls.push('calm');
        return 0;
      },
    });

    expect(await recovering.check()).toEqual({
      freeMb: 8192,
      floorMb: 5120,
      blocked: false,
      reclaimed: 2,
    });
    expect(await calm.check()).toEqual({
      freeMb: 20_000,
      floorMb: 5120,
      blocked: false,
      reclaimed: 0,
    });
    expect(reclaimCalls).toEqual(['recovering']);
  });

  test('the reported disk names the volume, its size and the workspaces folder it measured', async () => {
    const location = {
      volume: 'C:',
      totalMb: 243_000,
      path: 'C:\\Users\\ian\\AppData\\Roaming\\com.xiechimon.cairn\\workspaces',
    };
    const guard = new WorkspaceDiskGuard({
      measure: () => ({ freeMb: 76_800, location }),
      floorMb: 5120,
      reclaim: async () => 0,
    });

    expect(await guard.check()).toEqual({
      freeMb: 76_800,
      floorMb: 5120,
      blocked: false,
      reclaimed: 0,
      location,
    });
  });

  test('an unreadable volume does not block claims', async () => {
    const guard = new WorkspaceDiskGuard({
      measure: () => null,
      floorMb: 5120,
      reclaim: async () => 0,
    });
    expect((await guard.check()).blocked).toBe(false);
  });

  test('reports consecutive failed reclaim sweeps until one succeeds, so a sweep that always fails is visible', async () => {
    const guard = new WorkspaceDiskGuard({
      measure: () => ({ freeMb: 20_000 }),
      floorMb: 5120,
      reclaim: async () => 0,
    });
    expect(guard.current().reclaimFailures).toBeUndefined();

    guard.recordSweep(false);
    guard.recordSweep(false);
    expect(guard.current().reclaimFailures).toBe(2);
    expect((await guard.check()).reclaimFailures).toBe(2);

    guard.recordSweep(true);
    expect(guard.current().reclaimFailures).toBeUndefined();
  });
});
