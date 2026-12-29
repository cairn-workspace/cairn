import { describe, expect, test, vi } from 'vitest';
import {
  dispatchOarWorkerControlWithResult,
  resolvePendingWorkerControl,
} from '../src/routes/oar-streams/shared.js';
import type { AppContext } from '../src/system/context.js';

function makeCtx(runtime: string | null) {
  const sendToMachine = vi.fn((_machineId: string, event: { requestId: string }) => {
    resolvePendingWorkerControl({
      requestId: event.requestId,
      runEpoch: 1,
      ok: true,
    });
    return true;
  });
  const ctx = {
    team: { id: 'team-1' },
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            get: () => ({
              id: 'sess-1',
              teamId: 'team-1',
              machineId: 'mach-1',
              runtime,
              runEpoch: 1,
              runtimeSessionId: null,
            }),
          }),
        }),
      }),
    },
    machineHub: {
      isConnected: () => true,
      sendToMachine,
    },
  } as unknown as AppContext;
  return { ctx, sendToMachine };
}

describe('dispatchOarWorkerControlWithResult retired runtime guard', () => {
  test('rejects retired or unknown session runtimes with 409', async () => {
    const { ctx, sendToMachine } = makeCtx('retired-non-mcp-harness');
    await expect(
      dispatchOarWorkerControlWithResult(ctx, 'sess-1', { action: 'contextBreakdown' }),
    ).rejects.toMatchObject({
      status: 409,
      message: 'Session runtime "retired-non-mcp-harness" is no longer supported',
    });
    expect(sendToMachine).not.toHaveBeenCalled();
  });

  test('dispatches valid and null session runtimes normally', async () => {
    const valid = makeCtx('claude');
    const res1 = await dispatchOarWorkerControlWithResult(valid.ctx, 'sess-1', {
      action: 'contextBreakdown',
    });
    expect(res1.ok).toBe(true);
    expect(valid.sendToMachine).toHaveBeenCalledTimes(1);

    const legacy = makeCtx(null);
    const res2 = await dispatchOarWorkerControlWithResult(legacy.ctx, 'sess-1', {
      action: 'contextBreakdown',
    });
    expect(res2.ok).toBe(true);
    expect(legacy.sendToMachine).toHaveBeenCalledTimes(1);
  });
});
