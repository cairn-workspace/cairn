import { assertRoleTrustTier, MACHINE_API_ROUTES } from '@cairn/shared';
import type { Hono } from 'hono';
import { parseWith } from '../../lib/errors.js';
import { oarStreamStoreOf } from '../../services/oar/oar-worker-dispatch-context.js';
import { readWorkerHistory, searchWorkerHistory } from '../../services/oar/worker-history.js';
import type { AppContext } from '../../system/context.js';
import { jsonBody } from '../helpers.js';
import { oarHostToolHistoryReadBodySchema, oarHostToolHistorySearchBodySchema } from './schemas.js';
import { hostToolWorkerSession, machineRow } from './shared.js';

export function registerMachineOarHostHistoryRoutes(app: Hono, ctx: AppContext): void {
  app.post(MACHINE_API_ROUTES.oarHistorySearch, async (c) => {
    assertRoleTrustTier('worker', 'read_only');
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolHistorySearchBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const result = searchWorkerHistory(
      ctx.db,
      oarStreamStoreOf(ctx),
      { teamId: runner.teamId, sessionId: bound.id, machineId: runner.id },
      {
        query: body.query,
        ...(body.limit !== undefined ? { limit: body.limit } : {}),
        ...(body.beforeSeq !== undefined ? { beforeSeq: body.beforeSeq } : {}),
        ...(body.kinds !== undefined ? { kinds: body.kinds } : {}),
      },
    );
    return c.json(result);
  });

  app.post(MACHINE_API_ROUTES.oarHistoryRead, async (c) => {
    assertRoleTrustTier('worker', 'read_only');
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolHistoryReadBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const result = readWorkerHistory(
      ctx.db,
      oarStreamStoreOf(ctx),
      { teamId: runner.teamId, sessionId: bound.id, machineId: runner.id },
      {
        ...(body.seqs !== undefined ? { seqs: body.seqs } : {}),
        ...(body.beforeSeq !== undefined ? { beforeSeq: body.beforeSeq } : {}),
        ...(body.limit !== undefined ? { limit: body.limit } : {}),
        ...(body.offset !== undefined ? { offset: body.offset } : {}),
        ...(body.maxChars !== undefined ? { maxChars: body.maxChars } : {}),
      },
    );
    return c.json(result);
  });
}
