import { z } from 'zod';
import { nonBlankText } from '../records/common.js';

export const VOICE_CLOUD_TTS_PROVIDERS = ['openai', 'minimax', 'doubao', 'fish-audio'] as const;
export const voiceCloudTtsProviderSchema = z.enum(VOICE_CLOUD_TTS_PROVIDERS);
export type VoiceCloudTtsProvider = z.infer<typeof voiceCloudTtsProviderSchema>;

export const VOICE_LOCAL_TTS_MODEL_IDS = ['cosyvoice-2', 'fish-speech'] as const;
export const voiceLocalTtsModelIdSchema = z.enum(VOICE_LOCAL_TTS_MODEL_IDS);
export type VoiceLocalTtsModelId = z.infer<typeof voiceLocalTtsModelIdSchema>;

export const VOICE_TTS_DEFAULT_IDLE_UNLOAD_MS = 5 * 60_000;
export const VOICE_MAX_TEXT_CHARS = 32_000;
export const VOICE_DEFAULT_MAX_SENTENCES = 3;
export const VOICE_DEFAULT_MAX_SPOKEN_CHARS = 420;

export interface VoiceLocalTtsModelCatalogEntry {
  readonly id: VoiceLocalTtsModelId;
  readonly label: string;
  readonly approximateSizeBytes: number;
  readonly optInOnly: true;
  readonly defaultIdleUnloadMs: number;
  readonly languages: readonly string[];
}

export const VOICE_LOCAL_TTS_MODELS: readonly VoiceLocalTtsModelCatalogEntry[] = [
  {
    id: 'cosyvoice-2',
    label: 'CosyVoice 2',
    approximateSizeBytes: 1_200_000_000,
    optInOnly: true,
    defaultIdleUnloadMs: VOICE_TTS_DEFAULT_IDLE_UNLOAD_MS,
    languages: ['zh', 'en', 'ja', 'ko'],
  },
  {
    id: 'fish-speech',
    label: 'Fish Speech',
    approximateSizeBytes: 1_450_000_000,
    optInOnly: true,
    defaultIdleUnloadMs: VOICE_TTS_DEFAULT_IDLE_UNLOAD_MS,
    languages: ['zh', 'en', 'ja', 'ko', 'fr', 'de'],
  },
];

export const VOICE_TTS_ERROR_CODES = [
  'no_tts_backend',
  'local_model_not_installed',
  'cloud_auth_failed',
  'provider_error',
  'invalid_request',
  'aborted',
] as const;
export const voiceTtsErrorCodeSchema = z.enum(VOICE_TTS_ERROR_CODES);
export type VoiceTtsErrorCode = z.infer<typeof voiceTtsErrorCodeSchema>;

export const voiceSynthesisModeSchema = z.enum(['spoken-summary', 'verbatim']);
export type VoiceSynthesisMode = z.infer<typeof voiceSynthesisModeSchema>;

export const voiceSynthesisRequestSchema = z.object({
  text: nonBlankText.max(VOICE_MAX_TEXT_CHARS),
  mode: voiceSynthesisModeSchema.default('spoken-summary'),
  provider: voiceCloudTtsProviderSchema.optional(),
  model: z.string().min(1).max(128).optional(),
  voice: z.string().min(1).max(128).optional(),
  speed: z.number().min(0.5).max(2).optional(),
  maxSentences: z.number().int().min(1).max(5).optional(),
  preferredMachineId: z.string().min(1).max(128).optional(),
  localModelId: voiceLocalTtsModelIdSchema.optional(),
  allowLocalFallback: z.boolean().default(true),
});
export type VoiceSynthesisRequest = z.infer<typeof voiceSynthesisRequestSchema>;

export const voiceSpokenSummaryRequestSchema = z.object({
  text: nonBlankText.max(VOICE_MAX_TEXT_CHARS),
  maxSentences: z.number().int().min(1).max(5).optional(),
  maxChars: z.number().int().min(60).max(1200).optional(),
});
export type VoiceSpokenSummaryRequest = z.infer<typeof voiceSpokenSummaryRequestSchema>;

export const voiceSpokenSummarySchema = z.object({
  spokenText: z.string(),
  sentences: z.array(z.string()),
  chunks: z.array(z.string()),
  fullContentCard: z.string(),
  strippedBlocks: z.number().int().nonnegative(),
});
export type VoiceSpokenSummary = z.infer<typeof voiceSpokenSummarySchema>;

export const voiceTtsStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('summary'),
    summary: voiceSpokenSummarySchema,
  }),
  z.object({
    type: z.literal('audio'),
    chunkIndex: z.number().int().nonnegative(),
    totalChunks: z.number().int().positive(),
    sentence: z.string(),
    mimeType: z.string().min(1),
    audioBase64: z.string(),
    backend: z.enum(['cloud', 'local', 'system']),
    provider: z.string().min(1),
    machineId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('done'),
    totalChunks: z.number().int().nonnegative(),
    backend: z.enum(['cloud', 'local', 'system']),
    provider: z.string().min(1),
    fallbackUsed: z.boolean(),
    machineId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('error'),
    code: voiceTtsErrorCodeSchema,
    message: z.string().max(500),
    fallback: z.enum(['local-opt-in', 'configure-cloud-byok', 'none']),
  }),
]);
export type VoiceTtsStreamEvent = z.infer<typeof voiceTtsStreamEventSchema>;

export const voiceStatusResponseSchema = z.object({
  sttAvailable: z.boolean(),
  sttMachineId: z.string().min(1).nullable(),
  cloudProviders: z.array(
    z.object({
      provider: voiceCloudTtsProviderSchema,
      configured: z.boolean(),
      defaultModel: z.string().min(1),
      envKey: z.string().min(1),
    }),
  ),
  localModels: z.array(
    z.object({
      id: voiceLocalTtsModelIdSchema,
      label: z.string().min(1),
      approximateSizeBytes: z.number().int().positive(),
      optInOnly: z.literal(true),
      defaultIdleUnloadMs: z.number().int().positive(),
      languages: z.array(z.string().min(1)),
    }),
  ),
  localRunners: z.array(
    z.object({
      machineId: z.string().min(1),
      machineName: z.string().min(1),
      readyModels: z.array(z.string().min(1)),
      idleUnloadMs: z.number().int().positive(),
    }),
  ),
  systemTts: z
    .object({
      available: z.boolean(),
      engine: z.string().min(1).nullable(),
    })
    .optional(),
  activeVoice: z
    .object({
      backend: z.enum(['cloud', 'local', 'system', 'none']),
      provider: z.string().min(1).nullable(),
    })
    .optional(),
});
export type VoiceStatusResponse = z.infer<typeof voiceStatusResponseSchema>;
