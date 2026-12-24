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
  it('streams spoken summary + punctuation-chunked audio via cloud BYOK OpenAI without leaking API key', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    createSecret(
      { db, box: secretBox },
      {
        teamId: team.id,
        name: 'TTS_OPENAI_API_KEY',
        value: 'sk-test-voice-secret-9999',
        kind: 'env',
        projectId: null,
      },
    );

    const calls: Array<{ url: string; auth: string | null; input: string }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string };
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        input: body.input ?? '',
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
    expect(statusText).not.toContain('sk-test-voice-secret-9999');
    const statusJson = JSON.parse(statusText) as {
      cloudProviders: Array<{ provider: string; configured: boolean }>;
      localModels: Array<{ id: string; optInOnly: boolean }>;
    };
    expect(statusJson.cloudProviders.find((p) => p.provider === 'openai')?.configured).toBe(true);
    expect(statusJson.localModels.map((m) => m.id)).toEqual(['cosyvoice-2', 'fish-speech']);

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
        provider: 'openai',
      }),
    });
    expect(speakRes.status).toBe(200);
    expect(speakRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await speakRes.text();
    expect(sseText).not.toContain('sk-test-voice-secret-9999');

    const events = parseSseEvents(sseText);
    expect(events[0]?.event).toBe('summary');
    expect(events.filter((e) => e.event === 'audio')).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.auth).toBe('Bearer sk-test-voice-secret-9999');
    expect(calls[0]?.input).toBe('Build succeeded cleanly.');
    expect(calls[1]?.input).toBe('All tests passed!');
    expect(events.at(-1)?.event).toBe('done');
  });

  it('falls back to an online runner with opt-in CosyVoice 2 when cloud BYOK is unconfigured', async () => {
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
                id: 'cosyvoice-2',
                label: 'CosyVoice 2',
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
      expect(audio[0]?.provider).toBe('cosyvoice-2');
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
        name: 'TTS_OPENAI_API_KEY',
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
        provider: 'openai',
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

  it('supports MiniMax, Doubao, and Fish Audio BYOK cloud TTS payloads', async () => {
    const minimax = await synthesizeCloudChunk({
      provider: 'minimax',
      apiKey: 'mm-key',
      text: 'Hello MiniMax',
      fetchFn: async () =>
        new Response(JSON.stringify({ data: { audio: '494433' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(minimax.audio).toEqual(Buffer.from('494433', 'hex'));

    const doubao = await synthesizeCloudChunk({
      provider: 'doubao',
      apiKey: 'db-key',
      text: 'Hello Doubao',
      fetchFn: async () =>
        new Response(JSON.stringify({ data: Buffer.from('wav-bytes').toString('base64') }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(doubao.audio.toString('utf8')).toBe('wav-bytes');

    const fish = await synthesizeCloudChunk({
      provider: 'fish-audio',
      apiKey: 'fa-key',
      text: 'Hello Fish',
      fetchFn: async () =>
        new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        }),
    });
    expect(fish.audio).toEqual(Buffer.from([9, 8, 7]));
  });

  it('forwards speed for OpenAI and distinct request bodies for MiniMax and Doubao', async () => {
    let openAiBody = '';
    await synthesizeCloudChunk({
      provider: 'openai',
      apiKey: 'oa-key',
      text: 'Speed check',
      speed: 1.25,
      fetchFn: async (_url, init) => {
        openAiBody = String(init?.body ?? '');
        return new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
    });
    expect(JSON.parse(openAiBody)).toMatchObject({ input: 'Speed check', speed: 1.25 });

    let minimaxBody = '';
    await synthesizeCloudChunk({
      provider: 'minimax',
      apiKey: 'mm-key',
      text: 'MiniMax check',
      fetchFn: async (_url, init) => {
        minimaxBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ data: { audio: '494433' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(JSON.parse(minimaxBody)).toMatchObject({
      text: 'MiniMax check',
      voice_setting: { speed: 1 },
    });

    let doubaoAuth = '';
    let doubaoBody = '';
    await synthesizeCloudChunk({
      provider: 'doubao',
      apiKey: 'db-key',
      text: 'Doubao check',
      fetchFn: async (_url, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        doubaoAuth = headers?.authorization ?? '';
        doubaoBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ data: Buffer.from('ok').toString('base64') }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(doubaoAuth).toBe('Bearer;db-key');
    expect(JSON.parse(doubaoBody)).toMatchObject({ request: { text: 'Doubao check' } });
  });

  it('serves voice status, spoken-summary limits, and speak SSE routes with injected env and fetch', async () => {
    const s = setupFixture();
    const authHeaders: string[] = [];
    const routes = createVoiceRoutes({
      db: s.db,
      team: s.team,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      env: { OPENAI_API_KEY: 'sk-route-test' },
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
    expect(statusJson.cloudProviders.find((entry) => entry.provider === 'openai')?.configured).toBe(
      true,
    );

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
    expect(authHeaders).toEqual(['Bearer sk-route-test']);
  });
});
