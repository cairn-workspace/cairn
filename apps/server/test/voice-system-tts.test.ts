import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { createVoiceRoutes } from '../src/routes/voice.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import { detectSystemTtsEngine } from '../src/services/voice/system-tts.js';
import { getVoiceStatus, streamSpokenSummaryTts } from '../src/services/voice/tts-adapters.js';

function setupFixture() {
  const db = createDb(':memory:');
  const seeded = seed(db);
  const machineHub = new MachineWakeHub();
  const secretBox = createEphemeralSecretBox();
  return { db, team: seeded.team, machineHub, secretBox };
}

describe('fresh-install system TTS fallback (#6636)', () => {
  it('detects platform system TTS engines cleanly across macOS, Windows, and Linux', () => {
    expect(detectSystemTtsEngine('darwin', (cmd) => cmd === 'say')).toBe('macos-say');
    expect(detectSystemTtsEngine('win32', (cmd) => cmd === 'powershell')).toBe('windows-sapi');
    expect(detectSystemTtsEngine('linux', (cmd) => cmd === 'espeak-ng')).toBe('espeak-ng');
    expect(detectSystemTtsEngine('linux', (cmd) => cmd === 'espeak')).toBe('espeak');
    expect(detectSystemTtsEngine('linux', () => false)).toBeNull();
  });

  it('speaks answers on a fresh install with zero API keys via system TTS and reports activeVoice in status', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    const spoken: string[] = [];
    const systemSynthesize = async (input: { text: string }) => {
      spoken.push(input.text);
      return {
        audio: Buffer.from(`RIFF:${input.text}`),
        mimeType: 'audio/wav',
        modelId: 'macos-say',
      };
    };

    const status = getVoiceStatus({
      db,
      teamId: team.id,
      machineHub,
      secretBox,
      env: {},
      systemTtsEngine: 'macos-say',
      systemSynthesize,
    });
    expect(status.systemTts).toEqual({ available: true, engine: 'macos-say' });
    expect(status.activeVoice).toEqual({ backend: 'system', provider: 'macos-say' });
    expect(status.cloudProviders.map((p) => p.envKey)).toEqual([
      'TTS_OPENAI_API_KEY',
      'TTS_MINIMAX_API_KEY',
      'TTS_DOUBAO_API_KEY',
      'TTS_FISH_AUDIO_API_KEY',
    ]);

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
        systemTtsEngine: 'macos-say',
        systemSynthesize,
      },
      {
        text: 'Fresh install works out of the box. No API key needed!',
        mode: 'spoken-summary',
        allowLocalFallback: true,
      },
    )) {
      events.push(ev);
    }

    expect(spoken).toEqual(['Fresh install works out of the box.', 'No API key needed!']);
    const audioEvents = events.filter((e) => e.type === 'audio');
    expect(audioEvents).toHaveLength(2);
    expect(audioEvents[0]?.backend).toBe('system');
    expect(audioEvents[0]?.provider).toBe('macos-say');
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    expect(done?.backend).toBe('system');
    expect(done?.fallbackUsed).toBe(true);
  });

  it('prefers configured cloud BYOK provider over system TTS in activeVoice and returns no_tts_backend when all backends are unavailable', async () => {
    const { db, team, machineHub, secretBox } = setupFixture();
    const events: Array<{ type: string; code?: string }> = [];
    for await (const ev of streamSpokenSummaryTts(
      {
        db,
        teamId: team.id,
        machineHub,
        secretBox,
        env: {},
        systemTtsEngine: null,
        systemSynthesize: null,
      },
      { text: 'Hello.', mode: 'spoken-summary', allowLocalFallback: true },
    )) {
      events.push(ev);
    }
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.code).toBe('no_tts_backend');

    createSecret(
      { db, box: secretBox },
      {
        teamId: team.id,
        name: 'TTS_OPENAI_API_KEY',
        value: 'sk-test-cloud-key',
        kind: 'env',
        projectId: null,
      },
    );
    const app = new Hono().route(
      '/',
      createVoiceRoutes({
        db,
        team,
        machineHub,
        secretBox,
        env: {},
        systemTtsEngine: 'macos-say',
      }),
    );
    const res = await app.request(`/api/teams/${team.id}/voice/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      activeVoice?: { backend: string; provider: string | null };
    };
    expect(body.activeVoice).toEqual({ backend: 'cloud', provider: 'openai' });
  });
});
