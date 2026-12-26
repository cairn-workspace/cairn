import {
  mobileControlHolderSchema,
  mobileDeviceKindSchema,
  mobileInputCommandSchema,
  mobileStreamFrameSchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { notFound } from '../lib/errors.js';
import {
  createMobileBridgeService,
  type MobileBridgeService,
} from '../services/machines/mobile-bridge-service.js';
import { zodJson } from './helpers.js';

const openSessionBodySchema = z.object({
  machineId: z.string().min(1),
  deviceId: z.string().min(1),
  deviceKind: mobileDeviceKindSchema,
});

const acquireControlBodySchema = z.object({
  holder: mobileControlHolderSchema,
  holderId: z.string().min(1),
  forceTakeover: z.boolean().optional(),
});

const releaseControlBodySchema = z.object({
  holder: mobileControlHolderSchema,
  holderId: z.string().min(1),
});

const forwardInputBodySchema = z.object({
  holder: mobileControlHolderSchema,
  holderId: z.string().min(1),
  command: mobileInputCommandSchema,
});

function bridgeOf(ctx: AppContext): MobileBridgeService {
  if (!ctx.mobileBridge) {
    ctx.mobileBridge = createMobileBridgeService();
  }
  return ctx.mobileBridge;
}

function requireTeamSession(bridge: MobileBridgeService, sessionId: string, teamId: string) {
  const session = bridge.getSession(sessionId);
  if (!session || session.teamId !== teamId) {
    throw notFound(`mobile session ${sessionId}`);
  }
  return session;
}

export function createMobileRoutes(ctx: AppContext) {
  const textEncoder = new TextEncoder();

  return new Hono()
    .get('/api/mobile/sessions', (c) => {
      const bridge = bridgeOf(ctx);
      return c.json({ sessions: bridge.listSessions(ctx.team.id) });
    })
    .post('/api/mobile/sessions', zodJson(openSessionBodySchema), (c) => {
      const bridge = bridgeOf(ctx);
      const body = c.req.valid('json');
      const session = bridge.openSession({
        teamId: ctx.team.id,
        machineId: body.machineId,
        deviceId: body.deviceId,
        deviceKind: body.deviceKind,
      });
      return c.json(session, 201);
    })
    .get('/api/mobile/sessions/:sessionId', (c) => {
      const bridge = bridgeOf(ctx);
      const session = requireTeamSession(bridge, c.req.param('sessionId'), ctx.team.id);
      return c.json(session);
    })
    .delete('/api/mobile/sessions/:sessionId', (c) => {
      const bridge = bridgeOf(ctx);
      const session = requireTeamSession(bridge, c.req.param('sessionId'), ctx.team.id);
      bridge.closeSession(session.sessionId);
      return c.body(null, 204);
    })
    .post('/api/mobile/sessions/:sessionId/control', zodJson(acquireControlBodySchema), (c) => {
      const bridge = bridgeOf(ctx);
      const session = requireTeamSession(bridge, c.req.param('sessionId'), ctx.team.id);
      const body = c.req.valid('json');
      const result = bridge.acquireControl(
        session.sessionId,
        body.holder,
        body.holderId,
        body.forceTakeover === undefined ? undefined : { forceTakeover: body.forceTakeover },
      );
      return c.json(result, result.ok ? 200 : 409);
    })
    .delete('/api/mobile/sessions/:sessionId/control', zodJson(releaseControlBodySchema), (c) => {
      const bridge = bridgeOf(ctx);
      const session = requireTeamSession(bridge, c.req.param('sessionId'), ctx.team.id);
      const body = c.req.valid('json');
      const state = bridge.releaseControl(session.sessionId, body.holder, body.holderId);
      return c.json({ ok: true, state });
    })
    .post('/api/mobile/sessions/:sessionId/input', zodJson(forwardInputBodySchema), async (c) => {
      const bridge = bridgeOf(ctx);
      const session = requireTeamSession(bridge, c.req.param('sessionId'), ctx.team.id);
      const body = c.req.valid('json');
      const result = await bridge.forwardInput(
        session.sessionId,
        body.holder,
        body.holderId,
        body.command,
      );
      return c.json(result, result.ok ? 200 : 409);
    })
    .post('/api/mobile/sessions/:sessionId/frames', zodJson(mobileStreamFrameSchema), (c) => {
      const bridge = bridgeOf(ctx);
      const session = requireTeamSession(bridge, c.req.param('sessionId'), ctx.team.id);
      bridge.pushFrame(session.sessionId, c.req.valid('json'));
      return c.body(null, 202);
    })
    .get('/api/mobile/sessions/:sessionId/stream', (c) => {
      const bridge = bridgeOf(ctx);
      const session = requireTeamSession(bridge, c.req.param('sessionId'), ctx.team.id);
      const holderRaw = c.req.query('holder');
      const holderId = c.req.query('holderId');
      const parsedHolder = holderRaw === 'human' || holderRaw === 'agent' ? holderRaw : undefined;
      let unsubscribe = () => {};
      let cleaned = false;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        unsubscribe();
        if (parsedHolder !== undefined && holderId) {
          try {
            bridge.releaseControl(session.sessionId, parsedHolder, holderId);
          } catch {}
        }
      };

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          unsubscribe = bridge.subscribeFrames(session.sessionId, (frame) => {
            try {
              controller.enqueue(
                textEncoder.encode(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`),
              );
            } catch {
              cleanup();
            }
          });
          c.req.raw.signal.addEventListener(
            'abort',
            () => {
              cleanup();
              try {
                controller.close();
              } catch {}
            },
            { once: true },
          );
        },
        cancel() {
          cleanup();
        },
      });

      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        },
      });
    })
    .get('/api/machines/:id/mobile/capabilities', (c) => {
      const bridge = bridgeOf(ctx);
      const capabilities = bridge.getCapabilities(c.req.param('id'));
      return c.json(capabilities ?? { available: false });
    });
}
