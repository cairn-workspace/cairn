import { voiceSynthesisRequestSchema } from '@cairn/shared';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { SystemTtsEngine, SystemTtsSynthesizer } from '../integrations/voice/system-tts.js';
import {
  getVoiceStatus,
  type LocalTtsSynthesizer,
  streamSpokenSummaryTts,
} from '../integrations/voice/tts-adapters.js';
import { HttpError } from '../lib/errors.js';
import type { AppContext } from '../system/context.js';

export type VoiceRouteContext = Pick<AppContext, 'db' | 'team' | 'machineHub' | 'secretBox'> & {
  readonly ttsFetch?: typeof fetch;
  readonly localTtsSynthesize?: LocalTtsSynthesizer;
  readonly systemTtsEngine?: SystemTtsEngine | null;
  readonly systemTtsSynthesize?: SystemTtsSynthesizer | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

export function createVoiceRoutes(ctx: VoiceRouteContext) {
  return new Hono()
    .get('/api/teams/:id/voice/status', (c) => {
      const teamId = c.req.param('id');
      if (teamId !== ctx.team.id) throw new HttpError(404, 'team not found');
      const status = getVoiceStatus({
        db: ctx.db,
        teamId,
        machineHub: ctx.machineHub,
        secretBox: ctx.secretBox,
        ...(ctx.env !== undefined ? { env: ctx.env } : {}),
        ...(ctx.systemTtsEngine !== undefined ? { systemTtsEngine: ctx.systemTtsEngine } : {}),
        ...(ctx.systemTtsSynthesize !== undefined
          ? { systemSynthesize: ctx.systemTtsSynthesize }
          : {}),
      });
      c.header('cache-control', 'no-store');
      return c.json(status);
    })
    .post('/api/teams/:id/voice/speak', async (c) => {
      const teamId = c.req.param('id');
      if (teamId !== ctx.team.id) throw new HttpError(404, 'team not found');
      const parsed = voiceSynthesisRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new HttpError(400, 'invalid voice synthesis request');

      c.header('cache-control', 'no-store');
      return streamSSE(c, async (stream) => {
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        c.req.raw.signal.addEventListener('abort', onAbort, { once: true });
        stream.onAbort(onAbort);

        try {
          for await (const event of streamSpokenSummaryTts(
            {
              db: ctx.db,
              teamId,
              machineHub: ctx.machineHub,
              secretBox: ctx.secretBox,
              ...(ctx.env !== undefined ? { env: ctx.env } : {}),
              ...(ctx.ttsFetch !== undefined ? { fetchFn: ctx.ttsFetch } : {}),
              ...(ctx.localTtsSynthesize !== undefined
                ? { localSynthesize: ctx.localTtsSynthesize }
                : {}),
              ...(ctx.systemTtsEngine !== undefined
                ? { systemTtsEngine: ctx.systemTtsEngine }
                : {}),
              ...(ctx.systemTtsSynthesize !== undefined
                ? { systemSynthesize: ctx.systemTtsSynthesize }
                : {}),
            },
            parsed.data,
            controller.signal,
          )) {
            await stream.writeSSE({
              event: event.type,
              data: JSON.stringify(event),
            });
          }
        } finally {
          c.req.raw.signal.removeEventListener('abort', onAbort);
        }
      });
    });
}
