import { describe, expect, it } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { createSecret } from '../src/integrations/secrets.js';
import {
  batchShortCloudChunks,
  streamSpokenSummaryTts,
} from '../src/integrations/voice/tts-adapters.js';
import { MachineWakeHub } from '../src/machines/machine-wake-hub.js';
import { createEphemeralSecretBox } from './test-secret-box.js';

function setupGeminiFixture() {
  const db = openDbWithHandle(':memory:').db;
  const seeded = seed(db);
  const machineHub = new MachineWakeHub();
  const secretBox = createEphemeralSecretBox();
  createSecret(
    { db, box: secretBox },
    {
      teamId: seeded.team.id,
      name: 'TTS_GEMINI_API_KEY',
      value: 'gemini-test-secret-key',
      delivery: 'plaintext',
      projectId: null,
    },
  );
  return { db, team: seeded.team, machineHub, secretBox };
}

describe('cloud TTS batching and auto-mode system fallback (#8864)', () => {
  it('coalesces consecutive short sentences under maxChars while keeping long sentences split', () => {
    expect(batchShortCloudChunks(['第一句。', '第二句。', '第三句。'], 280)).toEqual([
      '第一句。 第二句。 第三句。',
    ]);
    const longA = 'A'.repeat(200);
    const longB = 'B'.repeat(200);
    expect(batchShortCloudChunks([longA, longB], 280)).toEqual([longA, longB]);
  });

  it('falls back seamlessly from Gemini 429 cloud_quota_used to system TTS in auto mode', async () => {
    const { db, team, machineHub, secretBox } = setupGeminiFixture();
    let cloudCalls = 0;
    const systemSpoken: string[] = [];

    const events: Array<{
      type: string;
      code?: string;
      backend?: string;
      provider?: string;
      fallbackUsed?: boolean;
    }> = [];
    for await (const ev of streamSpokenSummaryTts(
      {
        db,
        teamId: team.id,
        machineHub,
        secretBox,
        env: {},
        systemTtsEngine: 'macos-say',
        systemSynthesize: async (input) => {
          systemSpoken.push(input.text);
          return {
            audio: Buffer.from(`RIFF:${input.text}`),
            mimeType: 'audio/wav',
            modelId: 'macos-say',
          };
        },
        fetchFn: async () => {
          cloudCalls += 1;
          if (cloudCalls === 1) {
            const ssePayload = JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: 'audio/pcm;rate=24000',
                          data: Buffer.from([1, 2, 3, 4]).toString('base64'),
                        },
                      },
                    ],
                  },
                },
              ],
            });
            return new Response(`data: ${ssePayload}\n\n`, {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            });
          }
          return new Response(
            JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED quota exceeded' } }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          );
        },
      },
      {
        text: `${'第一段很长的内容，'.repeat(32)}。第二段应该触发429并切到系统朗读。`,
        mode: 'spoken-summary',
        allowLocalFallback: true,
      },
    )) {
      events.push(ev);
    }

    expect(cloudCalls).toBe(2);
    expect(systemSpoken).toHaveLength(1);
    const audios = events.filter((e) => e.type === 'audio');
    expect(audios).toHaveLength(2);
    expect(audios[0]?.backend).toBe('cloud');
    expect(audios[1]?.backend).toBe('system');
    expect(audios[1]?.provider).toBe('macos-say');
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      backend: 'system',
      fallbackUsed: true,
    });
  });

  it('keeps explicit provider failures honest when provider is locked without fallback', async () => {
    const { db, team, machineHub, secretBox } = setupGeminiFixture();
    let systemCalls = 0;

    const events: Array<{ type: string; code?: string }> = [];
    for await (const ev of streamSpokenSummaryTts(
      {
        db,
        teamId: team.id,
        machineHub,
        secretBox,
        env: {},
        systemTtsEngine: 'macos-say',
        systemSynthesize: async () => {
          systemCalls += 1;
          return { audio: Buffer.from([1]), mimeType: 'audio/wav', modelId: 'macos-say' };
        },
        fetchFn: async () =>
          new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }), {
            status: 429,
          }),
      },
      {
        text: '测试锁定 Gemini 时应如实报错。',
        provider: 'gemini',
        mode: 'spoken-summary',
        allowLocalFallback: false,
      },
    )) {
      events.push(ev);
    }

    expect(systemCalls).toBe(0);
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'cloud_quota_used',
    });
  });

  it('strips cloud voice IDs (e.g. Gemini Kore) when falling back to system TTS across fallback and subsequent chunks (#8896)', async () => {
    const { db, team, machineHub, secretBox } = setupGeminiFixture();
    const seenVoices: Array<string | undefined> = [];

    const events: Array<{ type: string; backend?: string; fallbackUsed?: boolean }> = [];
    for await (const ev of streamSpokenSummaryTts(
      {
        db,
        teamId: team.id,
        machineHub,
        secretBox,
        env: {},
        systemTtsEngine: 'macos-say',
        systemSynthesize: async (input) => {
          seenVoices.push(input.voice);
          return {
            audio: Buffer.from(`RIFF:${input.text}`),
            mimeType: 'audio/wav',
            modelId: 'macos-say',
          };
        },
        fetchFn: async () =>
          new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }), {
            status: 429,
          }),
      },
      {
        text: `${'第一段足够长触发分批，'.repeat(30)}。第二段继续走系统语音兜底。`,
        voice: 'Kore',
        mode: 'spoken-summary',
        allowLocalFallback: true,
      },
    )) {
      events.push(ev);
    }

    expect(seenVoices).toEqual([undefined, undefined]);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      backend: 'system',
      fallbackUsed: true,
    });
  });
});
