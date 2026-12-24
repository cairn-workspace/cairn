import type { VoiceCloudTtsProvider, VoiceTtsErrorCode } from '@cairn/shared';

export interface CloudTtsProviderSpec {
  readonly provider: VoiceCloudTtsProvider;
  readonly envKey: string;
  readonly fallbackEnvKeys: readonly string[];
  readonly defaultModel: string;
  readonly defaultVoice: string;
  readonly endpoint: string;
}

export const CLOUD_TTS_PROVIDER_SPECS: Record<VoiceCloudTtsProvider, CloudTtsProviderSpec> = {
  openai: {
    provider: 'openai',
    envKey: 'TTS_OPENAI_API_KEY',
    fallbackEnvKeys: ['OPENAI_API_KEY'],
    defaultModel: 'gpt-4o-mini-tts',
    defaultVoice: 'coral',
    endpoint: 'https://api.openai.com/v1/audio/speech',
  },
  minimax: {
    provider: 'minimax',
    envKey: 'TTS_MINIMAX_API_KEY',
    fallbackEnvKeys: ['MINIMAX_API_KEY'],
    defaultModel: 'speech-02-turbo',
    defaultVoice: 'female-shaonv',
    endpoint: 'https://api.minimax.chat/v1/t2a_v2',
  },
  doubao: {
    provider: 'doubao',
    envKey: 'TTS_DOUBAO_API_KEY',
    fallbackEnvKeys: ['DOUBAO_TTS_API_KEY'],
    defaultModel: 'doubao-tts',
    defaultVoice: 'zh_female_shuangkuaisisi_moon_bigtts',
    endpoint: 'https://openspeech.bytedance.com/api/v1/tts',
  },
  'fish-audio': {
    provider: 'fish-audio',
    envKey: 'TTS_FISH_AUDIO_API_KEY',
    fallbackEnvKeys: ['FISH_AUDIO_API_KEY'],
    defaultModel: 'speech-1.6',
    defaultVoice: 'default',
    endpoint: 'https://api.fish.audio/v1/tts',
  },
};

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
    if (input.provider === 'openai') {
      response = await input.fetchFn(spec.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          voice,
          input: input.text,
          response_format: 'mp3',
          ...(input.speed !== undefined ? { speed: input.speed } : {}),
        }),
        signal,
      });
    } else if (input.provider === 'minimax') {
      response = await input.fetchFn(spec.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          text: input.text,
          voice_setting: { voice_id: voice, speed: input.speed ?? 1 },
          audio_setting: { format: 'mp3' },
        }),
        signal,
      });
    } else if (input.provider === 'doubao') {
      response = await input.fetchFn(spec.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer;${input.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          audio: { voice_type: voice, encoding: 'mp3', speed_ratio: input.speed ?? 1 },
          request: { text: input.text, operation: 'query' },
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
          ...(voice !== 'default' ? { reference_id: voice } : {}),
        }),
        signal,
      });
    }

    if (response.status === 401 || response.status === 403) {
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
      const payload = (await response.json()) as { data?: { audio?: string } | string };
      if (typeof payload.data === 'string' && payload.data.length > 0) {
        return { audio: Buffer.from(payload.data, 'base64'), mimeType: 'audio/mpeg' };
      }
      if (typeof payload.data === 'object' && typeof payload.data?.audio === 'string') {
        return { audio: Buffer.from(payload.data.audio, 'hex'), mimeType: 'audio/mpeg' };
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
