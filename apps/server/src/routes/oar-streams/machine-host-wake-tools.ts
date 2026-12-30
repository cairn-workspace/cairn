import {
  automationFilterSchema,
  MACHINE_API_ROUTES,
  PR_SUBSCRIPTION_MAX_DEBOUNCE_MS,
  PR_SUBSCRIPTION_MAX_WAKES,
  prSubscriptionEventSchema,
  taskAppOfferSchema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import { todo } from '../../db/schema.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { oarStreamStoreOf } from '../../services/oar/oar-worker-dispatch-context.js';
import {
  cancelWatchUrl,
  createWatchUrl,
  scheduleSendLater,
  subscribeToPrMerge,
  WATCH_URL_MAX_TIMEOUT_SECONDS,
  WATCH_URL_MIN_TIMEOUT_SECONDS,
  WORKER_SEND_LATER_PREFIX,
} from '../../services/schedules/wake-tools.js';
import { offerTaskApp } from '../../services/tasks/task-apps.js';
import type { AppContext } from '../../system/context.js';
import { jsonBody, requestOrigin } from '../helpers.js';
import { oarHostToolSessionBindingShape } from './schemas.js';
import { hostToolWorkerSession, machineRow } from './shared.js';

const oarHostToolSendLaterBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256).optional(),
  note: z.string().trim().min(1).max(16_000),
  runAt: z.union([z.number().int().positive(), z.string().trim().min(1).max(128)]).optional(),
  delaySeconds: z.number().finite().positive().optional(),
});

const oarHostToolOfferAppBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  app: taskAppOfferSchema,
});

const oarHostToolSubscribePrBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256).optional(),
  prNumber: z.number().int().positive(),
  repo: z.string().trim().min(1).max(256).optional(),
  note: z.string().trim().min(1).max(16_000).optional(),
  events: z.array(prSubscriptionEventSchema).min(1).max(4).optional(),
  headSha: z.string().trim().min(7).max(64).optional(),
  allowedAuthors: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  selfAuthors: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  maxWakes: z.number().int().min(1).max(PR_SUBSCRIPTION_MAX_WAKES).optional(),
  debounceMs: z.number().int().min(0).max(PR_SUBSCRIPTION_MAX_DEBOUNCE_MS).optional(),
});

const oarHostToolWatchUrlBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256).optional(),
  note: z.string().trim().min(1).max(16_000).optional(),
  timeoutSeconds: z
    .number()
    .finite()
    .min(WATCH_URL_MIN_TIMEOUT_SECONDS)
    .max(WATCH_URL_MAX_TIMEOUT_SECONDS)
    .optional(),
  filter: automationFilterSchema.optional(),
});

const oarHostToolUnwatchUrlBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256).optional(),
  watchId: z.string().trim().min(1).max(256),
});

function requireLinkedTodo(
  ctx: AppContext,
  teamId: string,
  sessionId: string,
): { readonly id: string; readonly projectId: string | null } {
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

  app.post(MACHINE_API_ROUTES.oarApp, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolOfferAppBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const targetTodo = requireLinkedTodo(ctx, runner.teamId, bound.id);
    const app = offerTaskApp(ctx, {
      todoId: targetTodo.id,
      machineId: runner.id,
      sessionId: bound.id,
      offer: body.app,
    });
    return c.json({ name: app.name, status: app.status });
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
        ...(body.events !== undefined ? { events: body.events } : {}),
        ...(body.headSha !== undefined ? { headSha: body.headSha } : {}),
        ...(body.allowedAuthors !== undefined ? { allowedAuthors: body.allowedAuthors } : {}),
        ...(body.selfAuthors !== undefined ? { selfAuthors: body.selfAuthors } : {}),
        ...(body.maxWakes !== undefined ? { maxWakes: body.maxWakes } : {}),
        ...(body.debounceMs !== undefined ? { debounceMs: body.debounceMs } : {}),
      },
    );
    return c.json(record);
  });

  app.post(MACHINE_API_ROUTES.oarWatchUrl, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolWatchUrlBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const targetTodo = requireLinkedTodo(ctx, runner.teamId, bound.id);
    const record = createWatchUrl(
      { db: ctx.db, hub: ctx.hub },
      {
        teamId: runner.teamId,
        createdBy: `worker:${bound.id}`,
        todoId: targetTodo.id,
        projectId: targetTodo.projectId,
        origin: requestOrigin(c),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.timeoutSeconds !== undefined ? { timeoutSeconds: body.timeoutSeconds } : {}),
        ...(body.filter !== undefined ? { filter: body.filter } : {}),
      },
    );
    return c.json(record);
  });

  app.post(MACHINE_API_ROUTES.oarUnwatchUrl, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolUnwatchUrlBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const targetTodo = requireLinkedTodo(ctx, runner.teamId, bound.id);
    const result = cancelWatchUrl(
      { db: ctx.db, hub: ctx.hub, user: ctx.user },
      {
        teamId: runner.teamId,
        watchId: body.watchId,
        todoId: targetTodo.id,
      },
    );
    return c.json(result);
  });
}
