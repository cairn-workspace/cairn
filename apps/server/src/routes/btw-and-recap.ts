import { nonBlankText } from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  askChiefThreadBtw,
  askOarSessionBtw,
  askTodoBtw,
} from '../services/btw/btw-side-question.js';
import { oarStreamStoreOf } from '../services/oar/oar-worker-dispatch-context.js';
import { getTaskThreadRecap } from '../services/tasks/task-recap.js';
import { requireTeam, zodJson } from './helpers.js';
import { dispatchOarWorkerControlWithResult } from './oar-streams/shared.js';

const btwBodySchema = z.object({
  question: nonBlankText,
  model: nonBlankText.optional(),
});

export function createBtwAndRecapRoutes(ctx: AppContext) {
  const btwCtx = () => ({
    db: ctx.db,
    team: ctx.team,
    user: ctx.user,
    secretBox: ctx.secretBox,
    machineHub: ctx.machineHub,
    ...(ctx.oarCoordinatorSupervisor !== undefined
      ? { oarCoordinatorSupervisor: ctx.oarCoordinatorSupervisor }
      : {}),
    ...(ctx.btwIsolatedAnswer !== undefined ? { btwIsolatedAnswer: ctx.btwIsolatedAnswer } : {}),
    store: oarStreamStoreOf(ctx),
  });
  const dispatchControl = (
    sessionId: string,
    payload: Parameters<typeof dispatchOarWorkerControlWithResult>[2],
    timeoutMs?: number,
  ) => dispatchOarWorkerControlWithResult(ctx, sessionId, payload, timeoutMs);

  return new Hono()
    .post('/api/oar/sessions/:id/btw', zodJson(btwBodySchema), async (c) => {
      const body = c.req.valid('json');
      const res = await askOarSessionBtw(
        btwCtx(),
        c.req.param('id'),
        {
          question: body.question,
          ...(body.model !== undefined ? { model: body.model } : {}),
        },
        dispatchControl,
      );
      return c.json(res);
    })
    .post('/api/teams/:id/chief/threads/:tid/btw', zodJson(btwBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const res = await askChiefThreadBtw(btwCtx(), teamId, c.req.param('tid'), {
        question: body.question,
        ...(body.model !== undefined ? { model: body.model } : {}),
      });
      return c.json(res);
    })
    .post('/api/todos/:id/btw', zodJson(btwBodySchema), async (c) => {
      const body = c.req.valid('json');
      const res = await askTodoBtw(
        btwCtx(),
        c.req.param('id'),
        {
          question: body.question,
          ...(body.model !== undefined ? { model: body.model } : {}),
        },
        dispatchControl,
      );
      return c.json(res);
    })
    .get('/api/todos/:id/recap', (c) => {
      const acceptLanguage = c.req.header('accept-language');
      const recap = getTaskThreadRecap(
        { db: ctx.db, store: oarStreamStoreOf(ctx) },
        ctx.team.id,
        c.req.param('id'),
        acceptLanguage !== undefined ? { acceptLanguage } : undefined,
      );
      return c.json(recap);
    });
}
