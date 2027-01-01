import {
  automationFilterSchema,
  MACHINE_API_ROUTES,
  PR_SUBSCRIPTION_EVENTS,
  PR_SUBSCRIPTION_MAX_DEBOUNCE_MS,
  PR_SUBSCRIPTION_MAX_WAKES,
  prSubscriptionEventSchema,
  SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS,
  SCRIPT_PROBE_MAX_INTERVAL_SECONDS,
  SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MAX_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MIN_INTERVAL_SECONDS,
  SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MIN_TIMEOUT_SECONDS,
  taskAppOfferSchema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import { todo } from '../../db/schema.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { oarStreamStoreOf } from '../../runtime/oar/oar-worker-dispatch-context.js';
import { offerTaskApp } from '../../runtime/tasks/task-apps.js';
import { createScriptWatch } from '../../state/schedules/script-watch.js';
import {
  cancelWatch,
  createWatchUrl,
  scheduleSendLater,
  subscribeToPrMerge,
  WATCH_URL_MAX_TIMEOUT_SECONDS,
  WATCH_URL_MIN_TIMEOUT_SECONDS,
  WORKER_SEND_LATER_PREFIX,
} from '../../state/schedules/wake-tools.js';
import type { AppContext } from '../../system/context.js';
import { jsonBody, requestOrigin } from '../helpers.js';
import { oarHostToolSessionBindingShape } from './schemas.js';
import { hostToolWorkerSession, machineRow } from './shared.js';

const oarHostToolOfferAppBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  app: taskAppOfferSchema,
});

const oarHostToolWatchBodySchema = z.union([
  z.object({
    ...oarHostToolSessionBindingShape,
    requestId: z.string().min(1).max(256).optional(),
    action: z.literal('create'),
    kind: z.literal('timer'),
    note: z.string().trim().min(1).max(16_000),
    runAt: z.union([z.number().int().positive(), z.string().trim().min(1).max(128)]).optional(),
    delaySeconds: z.number().finite().positive().optional(),
  }),
  z.object({
    ...oarHostToolSessionBindingShape,
    requestId: z.string().min(1).max(256).optional(),
    action: z.literal('create'),
    kind: z.literal('pr'),
    prNumber: z.number().int().positive(),
    repo: z.string().trim().min(1).max(256).optional(),
    note: z.string().trim().min(1).max(16_000).optional(),
    events: z.array(prSubscriptionEventSchema).min(1).max(PR_SUBSCRIPTION_EVENTS.length).optional(),
    headSha: z.string().trim().min(7).max(64).optional(),
    allowedAuthors: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    selfAuthors: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    maxWakes: z.number().int().min(1).max(PR_SUBSCRIPTION_MAX_WAKES).optional(),
    debounceMs: z.number().int().min(0).max(PR_SUBSCRIPTION_MAX_DEBOUNCE_MS).optional(),
  }),
  z.object({
    ...oarHostToolSessionBindingShape,
    requestId: z.string().min(1).max(256).optional(),
    action: z.literal('create'),
    kind: z.literal('script'),
    command: z.string().trim().min(1).max(4_000),
    cwd: z.string().trim().min(1).max(4_096).optional(),
    intervalSeconds: z
      .number()
      .int()
      .min(SCRIPT_PROBE_MIN_INTERVAL_SECONDS)
      .max(SCRIPT_PROBE_MAX_INTERVAL_SECONDS)
      .optional(),
    probeTimeoutSeconds: z
      .number()
      .int()
      .min(SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS)
      .max(SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS)
      .optional(),
    timeoutSeconds: z
      .number()
      .int()
      .min(SCRIPT_PROBE_MIN_TIMEOUT_SECONDS)
      .max(SCRIPT_PROBE_MAX_TIMEOUT_SECONDS)
      .optional(),
    expectStdoutRegex: z.string().min(1).max(200).optional(),
    maxConsecutiveErrors: z
      .number()
      .int()
      .min(1)
      .max(SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS)
      .optional(),
    note: z.string().trim().min(1).max(16_000).optional(),
  }),
  z.object({
    ...oarHostToolSessionBindingShape,
    requestId: z.string().min(1).max(256).optional(),
    action: z.literal('create'),
    kind: z.literal('webhook'),
    note: z.string().trim().min(1).max(16_000).optional(),
    timeoutSeconds: z
      .number()
      .finite()
      .min(WATCH_URL_MIN_TIMEOUT_SECONDS)
      .max(WATCH_URL_MAX_TIMEOUT_SECONDS)
      .optional(),
    filter: automationFilterSchema.optional(),
  }),
  z.object({
    ...oarHostToolSessionBindingShape,
    requestId: z.string().min(1).max(256).optional(),
    action: z.literal('cancel'),
    watchId: z.string().trim().min(1).max(256),
  }),
]);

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
  app.post(MACHINE_API_ROUTES.oarApp, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolOfferAppBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const targetTodo = requireLinkedTodo(ctx, runner.teamId, bound.id);
    const appOffer = offerTaskApp(ctx, {
      todoId: targetTodo.id,
      machineId: runner.id,
      sessionId: bound.id,
      offer: body.app,
    });
    return c.json({ name: appOffer.name, status: appOffer.status });
  });

  app.post(MACHINE_API_ROUTES.oarWatch, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolWatchBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const targetTodo = requireLinkedTodo(ctx, runner.teamId, bound.id);
    if (body.action === 'cancel') {
      const result = cancelWatch(
        { db: ctx.db, hub: ctx.hub, user: ctx.user, machineHub: ctx.machineHub },
        {
          teamId: runner.teamId,
          watchId: body.watchId,
          todoId: targetTodo.id,
        },
      );
      return c.json(result);
    }
    if (body.kind === 'timer') {
      const record = scheduleSendLater(
        { db: ctx.db, hub: ctx.hub },
        {
          teamId: runner.teamId,
          createdBy: `${WORKER_SEND_LATER_PREFIX}${bound.id}`,
          todoId: targetTodo.id,
          projectId: targetTodo.projectId,
          note: body.note,
          machineHub: ctx.machineHub,
          ...(body.runAt !== undefined ? { runAt: body.runAt } : {}),
          ...(body.delaySeconds !== undefined ? { delaySeconds: body.delaySeconds } : {}),
        },
      );
      return c.json(record);
    }
    if (body.kind === 'pr') {
      const record = subscribeToPrMerge(
        { db: ctx.db, hub: ctx.hub },
        {
          teamId: runner.teamId,
          createdBy: `worker:${bound.id}`,
          todoId: targetTodo.id,
          projectId: targetTodo.projectId,
          prNumber: body.prNumber,
          machineHub: ctx.machineHub,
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
    }
    if (body.kind === 'script') {
      const record = createScriptWatch(
        { db: ctx.db, hub: ctx.hub, machineHub: ctx.machineHub },
        {
          teamId: runner.teamId,
          createdBy: `worker:${bound.id}`,
          machineId: runner.id,
          todoId: targetTodo.id,
          projectId: targetTodo.projectId,
          command: body.command,
          ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
          ...(body.note !== undefined ? { note: body.note } : {}),
          ...(body.intervalSeconds !== undefined ? { intervalSeconds: body.intervalSeconds } : {}),
          ...(body.probeTimeoutSeconds !== undefined
            ? { probeTimeoutSeconds: body.probeTimeoutSeconds }
            : {}),
          ...(body.timeoutSeconds !== undefined ? { timeoutSeconds: body.timeoutSeconds } : {}),
          ...(body.expectStdoutRegex !== undefined
            ? { expectStdoutRegex: body.expectStdoutRegex }
            : {}),
          ...(body.maxConsecutiveErrors !== undefined
            ? { maxConsecutiveErrors: body.maxConsecutiveErrors }
            : {}),
        },
      );
      return c.json(record);
    }
    const record = createWatchUrl(
      { db: ctx.db, hub: ctx.hub },
      {
        teamId: runner.teamId,
        createdBy: `worker:${bound.id}`,
        todoId: targetTodo.id,
        projectId: targetTodo.projectId,
        origin: requestOrigin(c),
        machineHub: ctx.machineHub,
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.timeoutSeconds !== undefined ? { timeoutSeconds: body.timeoutSeconds } : {}),
        ...(body.filter !== undefined ? { filter: body.filter } : {}),
      },
    );
    return c.json(record);
  });
}
