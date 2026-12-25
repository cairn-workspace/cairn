import { MACHINE_API_ROUTES } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { todo } from '../../db/schema.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { oarStreamStoreOf } from '../../services/oar/oar-worker-dispatch-context.js';
import {
  scheduleSendLater,
  subscribeToPrMerge,
  WORKER_SEND_LATER_PREFIX,
} from '../../services/schedules/wake-tools.js';
import { jsonBody } from '../helpers.js';
import { oarHostToolSessionBindingShape } from './schemas.js';
import { hostToolWorkerSession, machineRow } from './shared.js';

const oarHostToolSendLaterBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256).optional(),
  note: z.string().trim().min(1).max(16_000),
  runAt: z.union([z.number().int().positive(), z.string().trim().min(1).max(128)]).optional(),
  delaySeconds: z.number().finite().positive().optional(),
});

const oarHostToolSubscribePrBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256).optional(),
  prNumber: z.number().int().positive(),
  repo: z.string().trim().min(1).max(256).optional(),
  note: z.string().trim().min(1).max(16_000).optional(),
});

function requireLinkedTodo(
  ctx: AppContext,
  teamId: string,
  sessionId: string,
): { readonly id: string; readonly projectId: string } {
  const metadata = oarStreamStoreOf(ctx).readSessionMetadata(sessionId);
  const linkedTodo = ctx.db
    .select({ id: todo.id, projectId: todo.projectId })
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, teamId)))
    .get();
  if (linkedTodo === undefined) {
    throw new HttpError(404, 'worker session is not linked to a todo');
  }
  const projectId = metadata?.projectId ?? linkedTodo.projectId;
  return { id: linkedTodo.id, projectId };
}

export function registerMachineOarHostWakeToolRoutes(app: Hono, ctx: AppContext): void {
  app.post(MACHINE_API_ROUTES.oarSendLater, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolSendLaterBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const targetTodo = requireLinkedTodo(ctx, runner.teamId, bound.id);
    const record = scheduleSendLater(
      { db: ctx.db, hub: ctx.hub },
      {
        teamId: runner.teamId,
        createdBy: `${WORKER_SEND_LATER_PREFIX}${bound.id}`,
        todoId: targetTodo.id,
        projectId: targetTodo.projectId,
        note: body.note,
        ...(body.runAt !== undefined ? { runAt: body.runAt } : {}),
        ...(body.delaySeconds !== undefined ? { delaySeconds: body.delaySeconds } : {}),
      },
    );
    return c.json(record);
  });

  app.post(MACHINE_API_ROUTES.oarSubscribePr, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolSubscribePrBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const targetTodo = requireLinkedTodo(ctx, runner.teamId, bound.id);
    const record = subscribeToPrMerge(
      { db: ctx.db, hub: ctx.hub },
      {
        teamId: runner.teamId,
        createdBy: `worker:${bound.id}`,
        todoId: targetTodo.id,
        projectId: targetTodo.projectId,
        prNumber: body.prNumber,
        ...(body.repo !== undefined ? { repo: body.repo } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
      },
    );
    return c.json(record);
  });
}
