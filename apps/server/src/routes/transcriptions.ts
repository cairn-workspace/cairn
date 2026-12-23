import {
  TRANSCRIBE_CHANNELS,
  TRANSCRIBE_MAX_HINT_LENGTH,
  TRANSCRIBE_MAX_HINTS,
  TRANSCRIBE_SAMPLE_RATE,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { HttpError } from '../lib/errors.js';
import {
  type TranscribeGateway,
  TranscribeGatewayError,
  transcribeGatewayOf,
} from '../services/machines/transcribe-gateway.js';

const sessionBodySchema = z.object({
  language: z.string().max(32).optional(),
  machineId: z.string().max(128).optional(),
  model: z.string().min(1).max(64).optional(),
  vocabulary: z
    .array(z.string().max(TRANSCRIBE_MAX_HINT_LENGTH))
    .max(TRANSCRIBE_MAX_HINTS)
    .optional(),
});

export type TranscriptionRouteContext = Pick<
  AppContext,
  'db' | 'team' | 'machineHub' | 'secretBox' | 'trustedProxies'
> & {
  readonly gateway?: TranscribeGateway;
};

function gatewayFrom(ctx: TranscriptionRouteContext): TranscribeGateway {
  return (
    ctx.gateway ??
    transcribeGatewayOf({
      db: ctx.db,
      machineHub: ctx.machineHub,
      secretBox: ctx.secretBox,
      trustedProxies: ctx.trustedProxies,
    })
  );
}

function errorResponse(error: unknown) {
  if (error instanceof TranscribeGatewayError) {
    return {
      status: error.status as 400 | 401 | 409 | 429 | 502 | 503 | 504,
      body: {
        error: error.message,
        code: error.code,
        fallback: error.fallback,
      },
    };
  }
  throw error;
}

export function createTranscriptionRoutes(ctx: TranscriptionRouteContext) {
  return new Hono()
    .post('/api/teams/:id/transcriptions/session', async (c) => {
      const teamId = c.req.param('id');
      if (teamId !== ctx.team.id) throw new HttpError(404, 'team not found');
      const parsed = sessionBodySchema.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) throw new HttpError(400, 'invalid transcription session body');
      const body = parsed.data;
      try {
        const session = gatewayFrom(ctx).openSession({
          teamId,
          ...(body.language !== undefined ? { language: body.language } : {}),
          ...(body.machineId !== undefined ? { preferredMachineId: body.machineId } : {}),
          ...(body.model !== undefined ? { model: body.model } : {}),
          ...(body.vocabulary !== undefined ? { vocabulary: body.vocabulary } : {}),
        });
        c.header('cache-control', 'no-store');
        return c.json(session);
      } catch (error) {
        const mapped = errorResponse(error);
        return c.json(mapped.body, mapped.status);
      }
    })
    .post('/api/teams/:id/transcriptions', async (c) => {
      const teamId = c.req.param('id');
      if (teamId !== ctx.team.id) throw new HttpError(404, 'team not found');
      const contentType = c.req.header('content-type') ?? '';
      let audio: Buffer;
      let sampleRate = TRANSCRIBE_SAMPLE_RATE;
      let channels = TRANSCRIBE_CHANNELS;
      let language: string | undefined;
      let preferredMachineId: string | undefined;

      if (contentType.includes('multipart/form-data')) {
        const form = await c.req.formData();
        const file = form.get('audio');
        if (!(file instanceof File)) {
          return c.json(
            { error: 'Missing audio field', code: 'invalid_audio', fallback: 'none' },
            400,
          );
        }
        audio = Buffer.from(await file.arrayBuffer());
        const langField = form.get('language');
        if (typeof langField === 'string' && langField.trim() !== '') language = langField.trim();
        const machineField = form.get('machineId');
        if (typeof machineField === 'string' && machineField.trim() !== '') {
          preferredMachineId = machineField.trim();
        }
        const rateField = form.get('sampleRate');
        if (typeof rateField === 'string' && rateField !== '') sampleRate = Number(rateField);
        const channelsField = form.get('channels');
        if (typeof channelsField === 'string' && channelsField !== '') {
          channels = Number(channelsField);
        }
      } else {
        audio = Buffer.from(await c.req.arrayBuffer());
        const rateHeader = c.req.header('x-sample-rate') ?? c.req.query('sampleRate');
        if (rateHeader !== undefined && rateHeader !== '') sampleRate = Number(rateHeader);
        const channelsHeader = c.req.header('x-channels') ?? c.req.query('channels');
        if (channelsHeader !== undefined && channelsHeader !== '') {
          channels = Number(channelsHeader);
        }
        const langHeader = c.req.header('x-language') ?? c.req.query('language');
        if (langHeader !== undefined && langHeader.trim() !== '') language = langHeader.trim();
        const machineHeader = c.req.header('x-machine-id') ?? c.req.query('machineId');
        if (machineHeader !== undefined && machineHeader.trim() !== '') {
          preferredMachineId = machineHeader.trim();
        }
      }

      try {
        const result = await gatewayFrom(ctx).transcribeOnce({
          teamId,
          audio,
          sampleRate,
          channels,
          ...(language !== undefined ? { language } : {}),
          ...(preferredMachineId !== undefined ? { preferredMachineId } : {}),
        });
        c.header('cache-control', 'no-store');
        return c.json(result);
      } catch (error) {
        const mapped = errorResponse(error);
        return c.json(mapped.body, mapped.status);
      }
    });
}
