import {
  buildVoiceModeSystemPromptOverlay,
  extractSpokenSummary,
  VOICE_MODE_PROMPT,
  voiceSpokenSummaryRequestSchema,
  voiceSynthesisRequestSchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { AppContext } from '../context.js';
import { HttpError } from '../lib/errors.js';
import type { SystemTtsEngine, SystemTtsSynthesizer } from '../services/voice/system-tts.js';
import {
  getVoiceStatus,
  type LocalTtsSynthesizer,
  streamSpokenSummaryTts,
} from '../services/voice/tts-adapters.js';

export type VoiceRouteContext = Pick<AppContext, 'db' | 'team' | 'machineHub' | 'secretBox'> & {
  readonly ttsFetch?: typeof fetch;
  readonly localTtsSynthesize?: LocalTtsSynthesizer;
  readonly systemTtsEngine?: SystemTtsEngine | null;
  readonly systemTtsSynthesize?: SystemTtsSynthesizer | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

export function createVoiceRoutes(ctx: VoiceRouteContext) {
  return new Hono()
    .get('/api/teams/:id/voice/prompt', (c) => {
      const teamId = c.req.param('id');
      if (teamId !== ctx.team.id) throw new HttpError(404, 'team not found');
      const preferredLanguage = c.req.query('lang') ?? null;
      const prompt =
        buildVoiceModeSystemPromptOverlay({ active: true, preferredLanguage }) ?? VOICE_MODE_PROMPT;
      c.header('cache-control', 'no-store');
      return c.json({ prompt, additiveOnly: true });
    })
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
    .post('/api/teams/:id/voice/spoken-summary', async (c) => {
      const teamId = c.req.param('id');
      if (teamId !== ctx.team.id) throw new HttpError(404, 'team not found');
      const parsed = voiceSpokenSummaryRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) throw new HttpError(400, 'invalid spoken-summary request');
      const summary = extractSpokenSummary(parsed.data.text, {
        ...(parsed.data.maxSentences !== undefined
          ? { maxSentences: parsed.data.maxSentences }
          : {}),
        ...(parsed.data.maxChars !== undefined ? { maxChars: parsed.data.maxChars } : {}),
      });
      c.header('cache-control', 'no-store');
      return c.json(summary);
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
