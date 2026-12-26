import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client.js';
import { machine } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { createVoiceRoutes } from '../src/routes/voice.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import {
  CLOUD_TTS_PROVIDER_SPECS,
  streamSpokenSummaryTts,
  synthesizeCloudChunk,
} from '../src/services/voice/tts-adapters.js';

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const blocks = raw.split('\n\n').filter((b) => b.trim().length > 0);
  return blocks.map((block) => {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    return { event, data: JSON.parse(dataLines.join('\n')) };
  });
}

function setupFixture() {
  const db = createDb(':memory:');
  const seeded = seed(db);
  const machineHub = new MachineWakeHub();
  const secretBox = createEphemeralSecretBox();
  return { db, team: seeded.team, machineHub, secretBox };
}

describe('voice two-way TTS backend', () => {
  it('streams spoken summary + punctuation-chunked audio via Fish Audio s2.1-pro-free Mandarin voice without leaking API key', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    createSecret(
      { db, box: secretBox },
      {
        teamId: team.id,
        name: 'TTS_FISH_AUDIO_API_KEY',
        value: 'fish-test-voice-secret-9999',
        delivery: 'plaintext',
        projectId: null,
      },
    );

    const calls: Array<{
      url: string;
      auth: string | null;
      model: string | null;
      body: Record<string, unknown>;
    }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        model: headers.get('model'),
        body,
      });
      return new Response(new Uint8Array([0x49, 0x44, 0x33, calls.length]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    };

    const app = new Hono().route(
      '/',
      createVoiceRoutes({
        db,
        team,
        machineHub,
        secretBox,
        env: {},
        ttsFetch: fakeFetch,
      }),
    );

    const statusRes = await app.request(`/api/teams/${team.id}/voice/status`);
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain('fish-test-voice-secret-9999');
    const statusJson = JSON.parse(statusText) as {
      cloudProviders: Array<{ provider: string; configured: boolean; defaultModel: string }>;
    };
    expect(statusJson.cloudProviders.map((p) => p.provider)).toEqual(['fish-audio', 'gemini']);
    expect(statusJson.cloudProviders.find((p) => p.provider === 'fish-audio')).toMatchObject({
      configured: true,
      defaultModel: 's2.1-pro-free',
    });

    const speakRes = await app.request(`/api/teams/${team.id}/voice/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Build succeeded cleanly. All tests passed!\n\n```ts\nconst hidden = 1;\n```',
        provider: 'fish-audio',
        speed: 1.15,
      }),
    });
    expect(speakRes.status).toBe(200);
    expect(speakRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await speakRes.text();
    expect(sseText).not.toContain('fish-test-voice-secret-9999');

    const events = parseSseEvents(sseText);
    expect(events[0]?.event).toBe('summary');
    expect(events.filter((e) => e.event === 'audio')).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.auth).toBe('Bearer fish-test-voice-secret-9999');
    expect(calls[0]?.model).toBe('s2.1-pro-free');
    expect(calls[0]?.body).toMatchObject({
      text: 'Build succeeded cleanly.',
      format: 'mp3',
      reference_id: CLOUD_TTS_PROVIDER_SPECS['fish-audio'].defaultVoice,
      prosody: { speed: 1.15 },
    });
    expect(calls[1]?.body.text).toBe('All tests passed!');
    expect(events.at(-1)?.event).toBe('done');
  });

  it('streams Gemini SSE audio pieces into a WAV chunk', async () => {
    const pcm = Buffer.from([1, 2, 3, 4]);
    let requestedUrl = '';
    let apiKeyHeader = '';
    let body = '';
    const ssePayload = `data: ${JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/L16;codec=pcm;rate=24000',
                  data: pcm.toString('base64'),
                },
              },
            ],
          },
        },
      ],
    })}\n\n`;
    const chunk = await synthesizeCloudChunk({
      provider: 'gemini',
      apiKey: 'gm-test-key',
      text: 'Hello Gemini',
      voice: 'zh-cn-techagent-1',
      fetchFn: async (url, init) => {
        requestedUrl = String(url);
        const headers = new Headers(init?.headers);
        apiKeyHeader = headers.get('x-goog-api-key') ?? '';
        body = String(init?.body ?? '');
        return new Response(ssePayload, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    expect(requestedUrl).toContain('gemini-3.8-flash-lite-tts:streamGenerateContent?alt=sse');
    expect(apiKeyHeader).toBe('gm-test-key');
    expect(JSON.parse(body)).toMatchObject({
      contents: [{ parts: [{ text: 'Hello Gemini' }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'zh-cn-techagent-1' } } },
      },
    });
    expect(chunk.mimeType).toBe('audio/wav');
    expect(chunk.audio.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(chunk.audio.subarray(44)).toEqual(pcm);
  });

  it('classifies refused keys, missing TTS scope, and exhausted quota distinctly', async () => {
    await expect(
      synthesizeCloudChunk({
        provider: 'fish-audio',
        apiKey: 'bad',
        text: 'hi',
        fetchFn: async () => new Response('unauthorized', { status: 401 }),
      }),
    ).rejects.toMatchObject({ code: 'cloud_auth_failed' });

    await expect(
      synthesizeCloudChunk({
        provider: 'gemini',
        apiKey: 'bad',
        text: 'hi',
        fetchFn: async () =>
          new Response('{"error":{"message":"API_KEY_INVALID"}}', { status: 400 }),
      }),
    ).rejects.toMatchObject({ code: 'cloud_auth_failed' });

    await expect(
      synthesizeCloudChunk({
        provider: 'fish-audio',
        apiKey: 'noscope',
        text: 'hi',
        fetchFn: async () => new Response('missing required scope', { status: 403 }),
      }),
    ).rejects.toMatchObject({ code: 'cloud_key_scope' });

    await expect(
      synthesizeCloudChunk({
        provider: 'gemini',
        apiKey: 'quota',
        text: 'hi',
        fetchFn: async () => new Response('rate limited', { status: 429 }),
      }),
    ).rejects.toMatchObject({ code: 'cloud_quota_used' });
  });

  it('falls back to an online runner with any ready local model when cloud BYOK is unconfigured', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    db.insert(machine)
      .values({
        id: 'mach-voice-1',
        teamId: team.id,
        name: 'studio-mac',
        kind: 'local',
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          tts: {
            supported: true,
            available: true,
            idleUnloadMs: 300_000,
            models: [
              {
                id: 'matcha-zh-en',
                label: 'Matcha',
                sizeBytes: 120_000_000,
                state: 'ready',
              },
            ],
          },
        },
      })
      .run();
    const unsub = machineHub.subscribeMachine(team.id, 'mach-voice-1', () => {});

    try {
      const events: Array<{
        type: string;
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
          localSynthesize: async (req) => ({
            audio: Buffer.from(`pcm:${req.text}`),
            mimeType: 'audio/wav',
            modelId: req.modelId,
          }),
        },
        {
          text: 'Local fallback is ready. Playback starts immediately.',
          mode: 'spoken-summary',
          allowLocalFallback: true,
        },
      )) {
        events.push(ev);
      }

      expect(events[0]?.type).toBe('summary');
      const audio = events.filter((e) => e.type === 'audio');
      expect(audio).toHaveLength(2);
      expect(audio[0]?.backend).toBe('local');
      expect(audio[0]?.provider).toBe('matcha-zh-en');
      const done = events.at(-1);
      expect(done?.type).toBe('done');
      expect(done?.fallbackUsed).toBe(true);
    } finally {
      unsub();
    }
  });

  it('honors useSystem even when a cloud key is configured', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    createSecret(
      { db, box: secretBox },
      {
        teamId: team.id,
        name: 'TTS_FISH_AUDIO_API_KEY',
        value: 'unused-cloud-key',
        delivery: 'plaintext',
        projectId: null,
      },
    );
    const events: Array<{ type: string; backend?: string; fallbackUsed?: boolean }> = [];
    for await (const ev of streamSpokenSummaryTts(
      {
        db,
        teamId: team.id,
        machineHub,
        secretBox,
        env: {},
        systemTtsEngine: 'macos-say',
        systemSynthesize: async (req) => ({
          audio: Buffer.from(`wav:${req.text}`),
          mimeType: 'audio/wav',
          modelId: 'macos-say',
        }),
      },
      {
        text: 'System voice test.',
        mode: 'spoken-summary',
        useSystem: true,
        allowLocalFallback: true,
      },
    )) {
      events.push(ev);
    }
    expect(events.filter((e) => e.type === 'audio')).toHaveLength(1);
    expect(events.find((e) => e.type === 'audio')?.backend).toBe('system');
    expect(events.at(-1)).toMatchObject({ type: 'done', backend: 'system', fallbackUsed: false });
  });

  it('stops streaming chunks immediately on AbortSignal barge-in', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    createSecret(
      { db, box: secretBox },
      {
        teamId: team.id,
        name: 'TTS_FISH_AUDIO_API_KEY',
        value: 'fish-barge-in-key',
        kind: 'env',
        projectId: null,
      },
    );

    const controller = new AbortController();
    let synthesizedCount = 0;
    const fakeFetch: typeof fetch = async () => {
      synthesizedCount += 1;
      controller.abort();
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    };

    const events: Array<{ type: string; code?: string }> = [];
    for await (const ev of streamSpokenSummaryTts(
      {
        db,
        teamId: team.id,
        machineHub,
        secretBox,
        env: {},
        fetchFn: fakeFetch,
      },
      {
        text: 'First sentence finishes. Second sentence should be cancelled by barge-in. Third sentence too.',
        mode: 'spoken-summary',
        provider: 'fish-audio',
        allowLocalFallback: false,
      },
      controller.signal,
    )) {
      events.push(ev);
    }

    expect(synthesizedCount).toBe(1);
    expect(events.filter((e) => e.type === 'audio')).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.code).toBe('aborted');
  });

  it('serves voice status, spoken-summary limits, and speak SSE routes with injected env and fetch', async () => {
    const s = setupFixture();
    const authHeaders: string[] = [];
    const routes = createVoiceRoutes({
      db: s.db,
      team: s.team,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      env: { TTS_FISH_AUDIO_API_KEY: 'fish-route-test' },
      ttsFetch: async (_url, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        authHeaders.push(headers?.authorization ?? '');
        return new Response(new Uint8Array([4, 5, 6]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
    });

    const statusRes = await routes.request(`/api/teams/${s.team.id}/voice/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      cloudProviders: Array<{ provider: string; configured: boolean }>;
    };
    expect(
      statusJson.cloudProviders.find((entry) => entry.provider === 'fish-audio')?.configured,
    ).toBe(true);

    const bySentencesRes = await routes.request(`/api/teams/${s.team.id}/voice/spoken-summary`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Short one. Short two. Short three.',
        maxSentences: 1,
      }),
    });
    expect(bySentencesRes.status).toBe(200);
    const bySentencesJson = (await bySentencesRes.json()) as { sentences: string[] };
    expect(bySentencesJson.sentences).toHaveLength(1);

    const byCharsRes = await routes.request(`/api/teams/${s.team.id}/voice/spoken-summary`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'First sentence takes about forty characters. Second sentence pushes total way over sixty characters.',
        maxSentences: 3,
        maxChars: 60,
      }),
    });
    expect(byCharsRes.status).toBe(200);
    const byCharsJson = (await byCharsRes.json()) as { sentences: string[]; spokenText: string };
    expect(byCharsJson.sentences).toHaveLength(1);
    expect(byCharsJson.spokenText.length).toBeLessThanOrEqual(60);

    const speakRes = await routes.request(`/api/teams/${s.team.id}/voice/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello from voice route.' }),
    });
    expect(speakRes.status).toBe(200);
    const sseText = await speakRes.text();
    expect(sseText).toContain('event: audio');
    expect(authHeaders).toEqual(['Bearer fish-route-test']);
  });
});
