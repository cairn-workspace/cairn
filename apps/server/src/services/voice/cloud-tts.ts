import type { VoiceCloudTtsProvider, VoiceTtsErrorCode } from '@cairn/shared';
import { z } from 'zod';

export interface CloudTtsProviderSpec {
  readonly provider: VoiceCloudTtsProvider;
  readonly envKey: string;
  readonly defaultModel: string;
  readonly defaultVoice: string;
  readonly endpoint: string;
}

export const CLOUD_TTS_PROVIDER_SPECS: Record<VoiceCloudTtsProvider, CloudTtsProviderSpec> = {
  'fish-audio': {
    provider: 'fish-audio',
    envKey: 'TTS_FISH_AUDIO_API_KEY',
    defaultModel: 's3-pro-free',
    defaultVoice: '933563129e564b19a115bedd57b7406a',
    endpoint: 'https://api.fish.audio/v1/tts',
  },
  gemini: {
    provider: 'gemini',
    envKey: 'TTS_GEMINI_API_KEY',
    defaultModel: 'gemini-3.8-flash-lite-tts',
    defaultVoice: 'Kore',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/interactions',
  },
};

const geminiReplySchema = z.object({
  steps: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            type: z.string(),
            data: z.string().optional(),
            mime_type: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export interface SynthesizedAudioChunk {
  readonly audio: Buffer;
  readonly mimeType: string;
  readonly modelId?: string;
}

export class VoiceTtsError extends Error {
  constructor(
    readonly code: VoiceTtsErrorCode,
    message: string,
    readonly fallback: 'local-opt-in' | 'configure-cloud-byok' | 'none' = 'none',
  ) {
    super(message);
    this.name = 'VoiceTtsError';
  }
}

function combineSignals(
  parent?: AbortSignal,
  timeoutMs = 20_000,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}

export async function synthesizeCloudChunk(input: {
  readonly provider: VoiceCloudTtsProvider;
  readonly apiKey: string;
  readonly text: string;
  readonly model?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly fetchFn: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<SynthesizedAudioChunk> {
  const spec = CLOUD_TTS_PROVIDER_SPECS[input.provider];
  const model = input.model ?? spec.defaultModel;
  const voice = input.voice ?? spec.defaultVoice;
  const { signal, cleanup } = combineSignals(input.signal, input.timeoutMs ?? 20_000);

  try {
    let response: Response;
    if (input.provider === 'gemini') {
      response = await input.fetchFn(spec.endpoint, {
        method: 'POST',
        headers: { 'x-goog-api-key': input.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          input: input.text,
          response_format: { type: 'audio', mime_type: 'audio/wav' },
          generation_config: { speech_config: [{ voice }] },
        }),
        signal,
      });
    } else {
      response = await input.fetchFn(spec.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          'content-type': 'application/json',
          model,
        },
        body: JSON.stringify({
          text: input.text,
          format: 'mp3',
          reference_id: voice,
          ...(input.speed !== undefined ? { prosody: { speed: input.speed } } : {}),
        }),
        signal,
      });
    }

    const refusal = response.ok ? '' : await response.text();
    if ([401, 403].includes(response.status) || refusal.includes('API_KEY_INVALID')) {
      throw new VoiceTtsError(
        'cloud_auth_failed',
        `${input.provider} TTS authentication failed (${response.status})`,
        'configure-cloud-byok',
      );
    }
    if (!response.ok) {
      throw new VoiceTtsError(
        'provider_error',
        `${input.provider} TTS returned status ${response.status}`,
        'local-opt-in',
      );
    }

    const contentType = response.headers.get('content-type') ?? 'audio/mpeg';
    if (contentType.includes('application/json')) {
      const reply = geminiReplySchema.safeParse(await response.json());
      const audio = reply.data?.steps
        .filter((step) => step.type === 'model_output')
        .flatMap((step) => step.content ?? [])
        .findLast((part) => part.type === 'audio');
      if (audio?.data) {
        return {
          audio: Buffer.from(audio.data, 'base64'),
          mimeType: audio.mime_type?.split(';')[0] || 'audio/wav',
        };
      }
      throw new VoiceTtsError(
        'provider_error',
        `${input.provider} TTS response did not include audio payload`,
        'local-opt-in',
      );
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    return { audio: bytes, mimeType: contentType.split(';')[0] || 'audio/mpeg' };
  } catch (error) {
    if (input.signal?.aborted) {
      throw new VoiceTtsError('aborted', 'Voice synthesis interrupted by client barge-in', 'none');
    }
    if (error instanceof VoiceTtsError) throw error;
    throw new VoiceTtsError(
      'provider_error',
      error instanceof Error ? error.message : 'Cloud TTS synthesis failed',
      'local-opt-in',
    );
  } finally {
    cleanup();
  }
}
