import { z } from 'zod';

export const TRANSCRIBE_SAMPLE_RATE = 16_000;
export const TRANSCRIBE_CHANNELS = 1;
export const TRANSCRIBE_MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const TRANSCRIBE_MAX_FRAME_BYTES = 256 * 1024;
export const TRANSCRIBE_MAX_HINTS = 128;
export const TRANSCRIBE_MAX_HINT_LENGTH = 120;
export const TRANSCRIBE_DEFAULT_IDLE_UNLOAD_MS = 5 * 60_000;
export const TRANSCRIBE_TOKEN_TTL_MS = 60_000;
export const TRANSCRIBE_SESSION_TIMEOUT_MS = 30_000;

export const TRANSCRIBE_ERROR_CODES = [
  'no_capable_runner',
  'runner_offline',
  'engine_unavailable',
  'busy',
  'invalid_audio',
  'timeout',
  'failed',
] as const;
export const transcribeErrorCodeSchema = z.enum(TRANSCRIBE_ERROR_CODES);
export type TranscribeErrorCode = z.infer<typeof transcribeErrorCodeSchema>;

export const transcribeChannelRequestSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    machineId: z.string().min(1).max(128),
    sampleRate: z.literal(TRANSCRIBE_SAMPLE_RATE),
    channels: z.literal(TRANSCRIBE_CHANNELS),
    language: z.string().min(1).max(32).optional(),
    model: z.string().min(1).max(64).optional(),
    hints: z.array(z.string().min(1).max(TRANSCRIBE_MAX_HINT_LENGTH)).max(TRANSCRIBE_MAX_HINTS),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type TranscribeChannelRequest = z.infer<typeof transcribeChannelRequestSchema>;

export const machineTranscribeOpenEventSchema = z.object({
  type: z.literal('machine.transcribe.open'),
  channel: transcribeChannelRequestSchema,
});
export type MachineTranscribeOpenEvent = z.infer<typeof machineTranscribeOpenEventSchema>;

export const machineSpeechModelEventSchema = z.object({
  type: z.literal('machine.speech_model'),
  modelId: z.string().min(1).max(64),
  action: z.enum(['install', 'remove']),
});
export type MachineSpeechModelEvent = z.infer<typeof machineSpeechModelEventSchema>;

export const transcribeClientFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('commit') }),
  z.object({ type: z.literal('cancel') }),
]);
export type TranscribeClientFrame = z.infer<typeof transcribeClientFrameSchema>;

export const transcribeRunnerFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({
    type: z.literal('partial'),
    stable: z.string(),
    tentative: z.string(),
  }),
  z.object({
    type: z.literal('final'),
    text: z.string(),
  }),
  z.object({
    type: z.literal('error'),
    code: transcribeErrorCodeSchema,
    message: z.string().max(500),
  }),
]);
export type TranscribeRunnerFrame = z.infer<typeof transcribeRunnerFrameSchema>;

export const transcribeSessionResponseSchema = z.object({
  channelId: z.string().regex(/^[a-f0-9]{64}$/),
  machineId: z.string().min(1),
  machineName: z.string().min(1),
  wsPath: z.string().min(1),
  wsProtocols: z.array(z.string().min(1)).min(1),
  hintsCount: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
export type TranscribeSessionResponse = z.infer<typeof transcribeSessionResponseSchema>;

export const transcriptionResponseSchema = z.object({
  text: z.string(),
  machineId: z.string().min(1),
  machineName: z.string().min(1),
  hintsUsed: z.number().int().nonnegative(),
});
export type TranscriptionResponse = z.infer<typeof transcriptionResponseSchema>;

export const transcriptionErrorResponseSchema = z.object({
  error: z.string(),
  code: transcribeErrorCodeSchema,
  fallback: z.enum(['system-speech', 'none']),
});
export type TranscriptionErrorResponse = z.infer<typeof transcriptionErrorResponseSchema>;
