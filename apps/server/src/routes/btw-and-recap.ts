import { nonBlankText } from '@cairn/shared';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import {
  askChiefThreadBtw,
  askOarSessionBtw,
  askTodoBtw,
  type BtwDeltaCallback,
  type BtwSideQuestionInput,
  type BtwSideQuestionResponse,
} from '../services/btw/btw-side-question.js';
import { oarStreamStoreOf } from '../services/oar/oar-worker-dispatch-context.js';
import { getTaskThreadRecap } from '../services/tasks/task-recap.js';
import type { AppContext } from '../system/context.js';
import { requireTeam, zodJson } from './helpers.js';
import { dispatchOarWorkerControlWithResult } from './oar-streams/shared.js';

const btwHistoryTurnSchema = z.object({
  question: nonBlankText,
  answer: nonBlankText,
});

const btwBodySchema = z.object({
  question: nonBlankText,
  model: nonBlankText.optional(),
  history: z.array(btwHistoryTurnSchema).max(12).optional(),
  stream: z.boolean().optional(),
});

function buildBtwInput(
  body: z.infer<typeof btwBodySchema>,
  onDelta?: BtwDeltaCallback,
): BtwSideQuestionInput {
  return {
    question: body.question,
    ...(body.model !== undefined ? { model: body.model } : {}),
    ...(body.history !== undefined ? { history: body.history } : {}),
    ...(onDelta !== undefined ? { onDelta } : {}),
  };
}

async function respondBtw(
  c: Context,
  wantsStream: boolean,
  run: (onDelta?: BtwDeltaCallback) => Promise<BtwSideQuestionResponse>,
): Promise<Response> {
  if (!wantsStream) {
    return c.json(await run());
  }
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };
      try {
        const result = await run((delta) => {
          send({ type: 'delta', delta });
        });
        send({ type: 'done', result });
      } catch (error) {
        send({
          type: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  });
}

function requestsSse(c: Context, body: z.infer<typeof btwBodySchema>): boolean {
  return body.stream === true || (c.req.header('accept')?.includes('text/event-stream') ?? false);
}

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
    .post('/api/oar/sessions/:id/btw', zodJson(btwBodySchema), (c) => {
      const body = c.req.valid('json');
      const sessionId = c.req.param('id');
      return respondBtw(c, requestsSse(c, body), (onDelta) =>
        askOarSessionBtw(btwCtx(), sessionId, buildBtwInput(body, onDelta), dispatchControl),
      );
    })
    .post('/api/teams/:id/chief/threads/:tid/btw', zodJson(btwBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const threadId = c.req.param('tid');
      return respondBtw(c, requestsSse(c, body), (onDelta) =>
        askChiefThreadBtw(btwCtx(), teamId, threadId, buildBtwInput(body, onDelta)),
      );
    })
    .post('/api/todos/:id/btw', zodJson(btwBodySchema), (c) => {
      const body = c.req.valid('json');
      const todoId = c.req.param('id');
      return respondBtw(c, requestsSse(c, body), (onDelta) =>
        askTodoBtw(btwCtx(), todoId, buildBtwInput(body, onDelta), dispatchControl),
      );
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
