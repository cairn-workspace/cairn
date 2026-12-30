import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  dispatchOarWorkerControlWithResult,
  resolvePendingWorkerControl,
  type WorkerControlSessionRow,
} from '../src/routes/oar-streams/shared.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()?.dispose();
  }
});

function makeCtx(runtime: string | null) {
  const srv = bootServer();
  servers.push(srv);
  const machineId = insertMachine(srv);
  vi.spyOn(srv.ctx.machineHub, 'isConnected').mockReturnValue(true);
  const sendToMachine = vi
    .spyOn(srv.ctx.machineHub, 'sendToMachine')
    .mockImplementation((_machineId, event) => {
      if ('requestId' in event && typeof event.requestId === 'string') {
        resolvePendingWorkerControl({
          requestId: event.requestId,
          runEpoch: 1,
          ok: true,
        });
      }
      return true;
    });
  const loadSession = (): WorkerControlSessionRow => ({
    id: 'sess-1',
    teamId: srv.team.id,
    machineId,
    runtime,
    runEpoch: 1,
    runtimeSessionId: null,
  });
  return { ctx: srv.ctx, sendToMachine, loadSession };
}

describe('dispatchOarWorkerControlWithResult retired runtime guard', () => {
  test('rejects retired or unknown session runtimes with 409', async () => {
    const { ctx, sendToMachine, loadSession } = makeCtx('retired-non-mcp-harness');
    await expect(
      dispatchOarWorkerControlWithResult(
        ctx,
        'sess-1',
        { action: 'contextBreakdown' },
        20_000,
        loadSession,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: 'Session runtime "retired-non-mcp-harness" is no longer supported',
    });
    expect(sendToMachine).not.toHaveBeenCalled();
  });

  test('dispatches valid and null session runtimes normally', async () => {
    const valid = makeCtx('claude');
    const res1 = await dispatchOarWorkerControlWithResult(
      valid.ctx,
      'sess-1',
      { action: 'contextBreakdown' },
      20_000,
      valid.loadSession,
    );
    expect(res1.ok).toBe(true);
    expect(valid.sendToMachine).toHaveBeenCalledTimes(1);

    const legacy = makeCtx(null);
    const res2 = await dispatchOarWorkerControlWithResult(
      legacy.ctx,
      'sess-1',
      { action: 'contextBreakdown' },
      20_000,
      legacy.loadSession,
    );
    expect(res2.ok).toBe(true);
    expect(legacy.sendToMachine).toHaveBeenCalledTimes(1);
  });
});
