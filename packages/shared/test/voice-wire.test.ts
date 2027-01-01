import { describe, expect, it } from 'vitest';
import {
  VOICE_MAX_TEXT_CHARS,
  voiceLocalTtsModelIdSchema,
  voiceStatusResponseSchema,
  voiceSynthesisRequestSchema,
  voiceTtsStreamEventSchema,
} from '../src/protocol/voice-wire.js';

describe('voice-wire', () => {
  it('validates voiceLocalTtsModelIdSchema format and length bounds', () => {
    expect(voiceLocalTtsModelIdSchema.parse('kokoro-v1.0')).toBe('kokoro-v1.0');
    expect(voiceLocalTtsModelIdSchema.safeParse('Kokoro').success).toBe(false);
    expect(voiceLocalTtsModelIdSchema.safeParse('-leading-dash').success).toBe(false);
    expect(voiceLocalTtsModelIdSchema.safeParse('../escape').success).toBe(false);
    expect(voiceLocalTtsModelIdSchema.safeParse(`a${'b'.repeat(64)}`).success).toBe(false);
  });

  it('applies defaults and bounds on voiceSynthesisRequestSchema', () => {
    expect(voiceSynthesisRequestSchema.parse({ text: 'Hello world' })).toEqual({
      text: 'Hello world',
      mode: 'spoken-summary',
      allowLocalFallback: true,
    });
    expect(voiceSynthesisRequestSchema.safeParse({ text: '   ' }).success).toBe(false);
    expect(
      voiceSynthesisRequestSchema.safeParse({ text: 'x'.repeat(VOICE_MAX_TEXT_CHARS + 1) }).success,
    ).toBe(false);
    expect(voiceSynthesisRequestSchema.safeParse({ text: 'ok', speed: 0.4 }).success).toBe(false);
    expect(voiceSynthesisRequestSchema.safeParse({ text: 'ok', speed: 2.1 }).success).toBe(false);
    expect(voiceSynthesisRequestSchema.safeParse({ text: 'ok', maxSentences: 0 }).success).toBe(
      false,
    );
    expect(voiceSynthesisRequestSchema.safeParse({ text: 'ok', maxSentences: 6 }).success).toBe(
      false,
    );
  });

  it('validates voiceTtsStreamEventSchema variants and voiceStatusResponseSchema', () => {
    const events = [
      {
        type: 'summary',
        summary: {
          spokenText: 'Done.',
          sentences: ['Done.'],
          chunks: ['Done.'],
          fullContentCard: 'Done.',
          strippedBlocks: 0,
        },
      },
      {
        type: 'audio',
        chunkIndex: 0,
        totalChunks: 1,
        sentence: 'Done.',
        mimeType: 'audio/mpeg',
        audioBase64: 'AAAA',
        backend: 'cloud',
        provider: 'gemini',
      },
      {
        type: 'done',
        totalChunks: 1,
        backend: 'local',
        provider: 'kokoro',
        fallbackUsed: true,
        machineId: 'm-1',
      },
      {
        type: 'error',
        code: 'cloud_quota_used',
        message: 'Quota exceeded',
        fallback: 'local-opt-in',
      },
    ];
    for (const ev of events) {
      expect(voiceTtsStreamEventSchema.parse(ev).type).toBe(ev.type);
    }
    expect(
      voiceTtsStreamEventSchema.safeParse({
        type: 'error',
        code: 'cloud_quota_used',
        message: 'x'.repeat(501),
        fallback: 'none',
      }).success,
    ).toBe(false);

    const status = voiceStatusResponseSchema.parse({
      sttAvailable: true,
      sttMachineId: 'm-1',
      cloudProviders: [
        { provider: 'gemini', configured: true, defaultModel: 'tts-1', envKey: 'GEMINI_API_KEY' },
      ],
      localRunners: [
        { machineId: 'm-1', machineName: 'Mac', readyModels: ['kokoro-v1'], idleUnloadMs: 300000 },
      ],
      systemTts: { available: true, engine: 'say' },
      activeVoice: { backend: 'cloud', provider: 'gemini' },
    });
    expect(status.activeVoice?.backend).toBe('cloud');
  });
});
