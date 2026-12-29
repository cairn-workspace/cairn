import {
  TRANSCRIBE_CHANNELS,
  TRANSCRIBE_MAX_HINT_LENGTH,
  TRANSCRIBE_MAX_HINTS,
  TRANSCRIBE_SAMPLE_RATE,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError } from '../lib/errors.js';
import {
  type TranscribeGateway,
  TranscribeGatewayError,
  transcribeGatewayOf,
} from '../services/machines/transcribe-gateway.js';
import type { AppContext } from '../system/context.js';

const modelSchema = z.string().min(1).max(64);
const vocabularySchema = z
  .array(z.string().max(TRANSCRIBE_MAX_HINT_LENGTH))
  .max(TRANSCRIBE_MAX_HINTS);

const sessionBodySchema = z.object({
  language: z.string().max(32).optional(),
  machineId: z.string().max(128).optional(),
  model: modelSchema.optional(),
  vocabulary: vocabularySchema.optional(),
});

function parseOptionalModel(
  raw: string | null | undefined,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: undefined };
  const parsed = modelSchema.safeParse(trimmed);
  if (!parsed.success) return { ok: false, error: 'invalid transcription model' };
  return { ok: true, value: parsed.data };
}

function parseOptionalVocabulary(
  raw: string | null | undefined,
): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: undefined };
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'invalid transcription vocabulary' };
  }
  const parsed = vocabularySchema.safeParse(decoded);
  if (!parsed.success) return { ok: false, error: 'invalid transcription vocabulary' };
  return { ok: true, value: parsed.data };
}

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
      let model: string | undefined;
      let vocabulary: string[] | undefined;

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
        const modelField = form.get('model');
        if (typeof modelField === 'string') {
          const parsedModel = parseOptionalModel(modelField);
          if (!parsedModel.ok) return c.json({ error: parsedModel.error }, 400);
          model = parsedModel.value;
        }
        const vocabField = form.get('vocabulary');
        if (typeof vocabField === 'string') {
          const parsedVocab = parseOptionalVocabulary(vocabField);
          if (!parsedVocab.ok) return c.json({ error: parsedVocab.error }, 400);
          vocabulary = parsedVocab.value;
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
        const parsedModel = parseOptionalModel(c.req.header('x-model') ?? c.req.query('model'));
        if (!parsedModel.ok) return c.json({ error: parsedModel.error }, 400);
        model = parsedModel.value;
        const parsedVocab = parseOptionalVocabulary(
          c.req.header('x-vocabulary') ?? c.req.query('vocabulary'),
        );
        if (!parsedVocab.ok) return c.json({ error: parsedVocab.error }, 400);
        vocabulary = parsedVocab.value;
      }

      try {
        const result = await gatewayFrom(ctx).transcribeOnce({
          teamId,
          audio,
          sampleRate,
          channels,
          ...(language !== undefined ? { language } : {}),
          ...(preferredMachineId !== undefined ? { preferredMachineId } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(vocabulary !== undefined ? { vocabulary } : {}),
        });
        c.header('cache-control', 'no-store');
        return c.json(result);
      } catch (error) {
        const mapped = errorResponse(error);
        return c.json(mapped.body, mapped.status);
      }
    });
}
