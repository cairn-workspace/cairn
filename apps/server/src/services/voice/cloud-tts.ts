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
    defaultModel: 's2.1-pro-free',
    defaultVoice: '74c6aba5cbf94a15bbdc547ffce5cb38',
    endpoint: 'https://api.fish.audio/v1/tts',
  },
  gemini: {
    provider: 'gemini',
    envKey: 'TTS_GEMINI_API_KEY',
    defaultModel: 'gemini-3.8-flash-lite-tts',
    defaultVoice: 'Kore',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
  },
};

const geminiPieceSchema = z.object({
  candidates: z.array(
    z.object({
      content: z.object({
        parts: z.array(
          z.object({
            inlineData: z.object({ mimeType: z.string(), data: z.string() }).optional(),
          }),
        ),
      }),
    }),
  ),
});

const PCM_RATE = 24_000;

function wavOfPcm(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function geminiAudio(stream: string): Buffer | null {
  const pieces = stream
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .flatMap(
      (line) => geminiPieceSchema.safeParse(JSON.parse(line.slice(5))).data?.candidates ?? [],
    )
    .flatMap((candidate) => candidate.content.parts)
    .flatMap((part) => part.inlineData ?? []);
  if (pieces.length === 0) return null;
  const rate = Number(/rate=(\d+)/.exec(pieces[0]?.mimeType ?? '')?.[1] ?? PCM_RATE);
  return wavOfPcm(Buffer.concat(pieces.map((piece) => Buffer.from(piece.data, 'base64'))), rate);
}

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
      response = await input.fetchFn(`${spec.endpoint}/${model}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'x-goog-api-key': input.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: input.text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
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
    if (response.status === 403 && refusal.includes('scope')) {
      throw new VoiceTtsError(
        'cloud_key_scope',
        `${input.provider} key is not allowed to read aloud`,
        'configure-cloud-byok',
      );
    }
    if (response.status === 429) {
      throw new VoiceTtsError(
        'cloud_quota_used',
        `${input.provider} has no free reading left for now`,
        'local-opt-in',
      );
    }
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

    if (input.provider === 'gemini') {
      const audio = geminiAudio(await response.text());
      if (audio) return { audio, mimeType: 'audio/wav' };
      throw new VoiceTtsError(
        'provider_error',
        `${input.provider} TTS response did not include audio payload`,
        'local-opt-in',
      );
    }

    const contentType = response.headers.get('content-type') ?? 'audio/mpeg';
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
