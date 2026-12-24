import type { MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client.js';
import { machine } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { sha256Hex } from '../src/lib/crypto.js';

import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { createVoiceRoutes } from '../src/routes/voice.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import {
  streamSpokenSummaryTts,
  synthesizeCloudChunk,
} from '../src/services/voice/tts-adapters.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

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

function localVoiceRunner(s: TestServer) {
  const runnerToken = 'voice-runner-token';
  const machineId = insertMachine(s, {
    name: 'mini',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      tts: {
        supported: true,
        available: true,
        models: [{ id: 'matcha-zh-en', label: 'Matcha', sizeBytes: 1_000, state: 'ready' }],
      },
    },
  });
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(runnerToken) })
    .where(eq(machine.id, machineId))
    .run();
  return { runnerToken, machineId };
}

describe('voice two-way TTS backend', () => {
  it('streams spoken summary + punctuation-chunked audio via cloud BYOK Fish Audio without leaking API key', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    createSecret(
      { db, box: secretBox },
      {
        teamId: team.id,
        name: 'TTS_FISH_AUDIO_API_KEY',
        value: 'fish-test-voice-secret-9999',
        kind: 'env',
        projectId: null,
      },
    );

    const calls: Array<{ url: string; auth: string | null; input: string }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        input: body.text ?? '',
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
      cloudProviders: Array<{ provider: string; configured: boolean }>;
    };
    expect(statusJson.cloudProviders.find((p) => p.provider === 'fish-audio')?.configured).toBe(
      true,
    );

    const summaryRes = await app.request(`/api/teams/${team.id}/voice/spoken-summary`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Tests passed. Ready to merge.\n```ts\nconst x = 1;\n```',
      }),
    });
    expect(summaryRes.status).toBe(200);
    const summaryJson = (await summaryRes.json()) as {
      chunks: string[];
      fullContentCard: string;
    };
    expect(summaryJson.chunks).toEqual(['Tests passed.', 'Ready to merge.']);
    expect(summaryJson.fullContentCard).toContain('const x = 1;');

    const speakRes = await app.request(`/api/teams/${team.id}/voice/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Build succeeded cleanly. All tests passed!\n\n```ts\nconst hidden = 1;\n```',
        provider: 'fish-audio',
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
    expect(calls[0]?.input).toBe('Build succeeded cleanly.');
    expect(calls[1]?.input).toBe('All tests passed!');
    expect(events.at(-1)?.event).toBe('done');
  });

  it('falls back to an online runner with opt-in Matcha when cloud BYOK is unconfigured', async () => {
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
                sizeBytes: 1_200_000_000,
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

  it('stops streaming chunks immediately on AbortSignal barge-in', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    createSecret(
      { db, box: secretBox },
      {
        teamId: team.id,
        name: 'TTS_FISH_AUDIO_API_KEY',
        value: 'sk-barge-in-key',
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

  it('uses a key saved from the app, which is stored as a secret and not as an environment variable', async () => {
    const s = bootServer({ authToken: 'owner-token' });
    try {
      const headers = { authorization: 'Bearer owner-token', 'content-type': 'application/json' };
      const at = `/api/teams/${s.team.id}`;
      const saved = await s.app.request(`${at}/secrets`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'TTS_GEMINI_API_KEY',
          value: 'saved-in-settings',
          delivery: 'plaintext',
        }),
      });
      expect(saved.status).toBe(201);
      const status = await s.app.request(`${at}/voice/status`, { headers });
      const { cloudProviders } = (await status.json()) as {
        cloudProviders: { provider: string; configured: boolean }[];
      };
      expect(cloudProviders.find((one) => one.provider === 'gemini')?.configured).toBe(true);
    } finally {
      s.dispose();
    }
  });

  it('asks Fish Audio for its free model, always in the same voice', async () => {
    let sent: RequestInit | undefined;
    const fish = await synthesizeCloudChunk({
      provider: 'fish-audio',
      apiKey: 'fa-key',
      text: '改好了',
      fetchFn: async (_url, init) => {
        sent = init;
        return new Response(new Uint8Array([9, 8, 7]), {
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
    });
    expect(fish.audio).toEqual(Buffer.from([9, 8, 7]));
    expect(new Headers(sent?.headers).get('model')).toBe('s2.1-pro-free');
    expect(JSON.parse(String(sent?.body))).toEqual({
      text: '改好了',
      format: 'mp3',
      reference_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it('reads the audio out of a Gemini answer, and names a refused key', async () => {
    const say = (reply: Response, seen: (init?: RequestInit) => void = () => {}) =>
      synthesizeCloudChunk({
        provider: 'gemini',
        apiKey: 'gm-key',
        text: '改好了',
        voice: 'Leda',
        fetchFn: async (_url, init) => {
          seen(init);
          return reply;
        },
      });
    const piece = (data: string) =>
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/l16; rate=24000; channels=1', data } }] } }] })}\r\n\r\n`;
    let body = '';
    const spoken = await say(new Response(piece('AQI=') + piece('AwQ=')), (init) => {
      body = String(init?.body);
    });
    expect(spoken.mimeType).toBe('audio/wav');
    expect(spoken.audio.subarray(0, 4).toString()).toBe('RIFF');
    expect(spoken.audio.readUInt32LE(24)).toBe(24_000);
    expect([...spoken.audio.subarray(44)]).toEqual([1, 2, 3, 4]);
    expect(JSON.parse(body)).toMatchObject({
      contents: [{ parts: [{ text: '改好了' }] }],
      generationConfig: {
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Leda' } } },
      },
    });
    const refused = [{ error: { details: [{ reason: 'API_KEY_INVALID' }] } }];
    await expect(say(Response.json(refused, { status: 400 }))).rejects.toMatchObject({
      code: 'cloud_auth_failed',
    });
    const without = { status: 403, message: 'does not have the required scope' };
    await expect(say(Response.json(without, { status: 403 }))).rejects.toMatchObject({
      code: 'cloud_key_scope',
    });
    await expect(say(Response.json({}, { status: 429 }))).rejects.toMatchObject({
      code: 'cloud_quota_used',
    });
    await expect(say(new Response('data: {}\n\n'))).rejects.toMatchObject({
      code: 'provider_error',
    });
  });

  it('never reads with a key that was stored for something else', async () => {
    const s = setupFixture();
    const env = { OPENAI_API_KEY: 'a', GEMINI_API_KEY: 'b', FISH_AUDIO_API_KEY: 'c' };
    const status = await createVoiceRoutes({ ...s, env }).request(
      `/api/teams/${s.team.id}/voice/status`,
    );
    const { cloudProviders } = (await status.json()) as {
      cloudProviders: { provider: string; configured: boolean }[];
    };
    expect(cloudProviders.map((one) => [one.provider, one.configured])).toEqual([
      ['fish-audio', false],
      ['gemini', false],
    ]);
  });

  it('a chosen local voice is read by the runner that has it, even with a cloud key stored', async () => {
    const s = bootServer({ authToken: 'owner-token' });
    try {
      const { runnerToken, machineId } = localVoiceRunner(s);
      const asked: MachineStreamEvent[] = [];
      const connection = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        asked.push(event);
        if (event.type !== 'machine.voice.speak') return;
        void s.app.request(`/api/machine/voice-speak/${event.requestId}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${runnerToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            connectionId: s.machineHub.connectionId(machineId),
            result: {
              status: 'spoken',
              mimeType: 'audio/wav',
              audioBase64: 'A'.repeat(3 * 1024 * 1024),
            },
          }),
        });
      });
      createSecret(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          name: 'TTS_FISH_AUDIO_API_KEY',
          value: 'unused',
          kind: 'env',
          projectId: null,
        },
      );
      const spoken = await s.app.request(`/api/teams/${s.team.id}/voice/speak`, {
        method: 'POST',
        headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
        body: JSON.stringify({ text: '改好了。', localModelId: 'matcha-zh-en' }),
      });
      const events = parseSseEvents(await spoken.text());
      connection();
      expect(events.map((one) => one.event)).toEqual(['summary', 'audio', 'done']);
      expect(events[1]?.data).toMatchObject({ backend: 'local', mimeType: 'audio/wav' });
      expect(asked).toMatchObject([
        { type: 'machine.voice.speak', modelId: 'matcha-zh-en', text: '改好了。' },
      ]);
    } finally {
      s.dispose();
    }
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
