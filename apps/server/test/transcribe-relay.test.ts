import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { openDbWithHandle } from '../src/db/client.js';
import { machine, project } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { createTranscriptionRoutes } from '../src/routes/transcriptions.js';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import {
  collectVocabularyHints,
  createTranscribeGateway,
} from '../src/services/machines/transcribe-gateway.js';

function createHarness() {
  const db = openDbWithHandle(':memory:').db;
  const seeded = seed(db);
  const machineHub = new MachineWakeHub();
  const secretBox = createEphemeralSecretBox();
  const logs: string[] = [];
  const gateway = createTranscribeGateway({
    db,
    machineHub,
    secretBox,
    log: (line) => logs.push(line),
  });
  const app = new Hono().route(
    '/',
    createTranscriptionRoutes({
      db,
      team: seeded.team,
      machineHub,
      secretBox,
      gateway,
    }),
  );
  const server = createServer(getRequestListener(app.fetch));
  gateway.attach(server);
  return {
    db,
    team: seeded.team,
    machineHub,
    secretBox,
    gateway,
    logs,
    app,
    server,
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('no address');
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      gateway.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('transcribe relay and routes', () => {
  it('returns structured no_capable_runner error when no online runner supports transcribe', async () => {
    const h = createHarness();
    try {
      const res = await h.app.request(`/api/teams/${h.team.id}/transcriptions`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array([0, 0, 1, 0]),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: expect.any(String),
        code: 'no_capable_runner',
        fallback: 'system-speech',
      });
    } finally {
      await h.close();
    }
  });

  it('collects project, repo, agent, and machine names as vocabulary hints', async () => {
    const h = createHarness();
    try {
      h.db
        .insert(project)
        .values({
          id: 'proj-alpha',
          teamId: h.team.id,
          name: 'Cairn Control',
          repoName: 'cairn',
          githubRepo: 'cairn-workspace/cairn',
        })
        .run();
      h.db
        .insert(machine)
        .values({
          id: 'm-studio',
          teamId: h.team.id,
          name: 'Mac-Studio',
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            computerName: 'Ian Studio',
            transcribe: { supported: true, available: true, sampleRate: 16_000, streaming: true },
            acp: {
              agents: [{ id: 'voice-agent', name: 'VoiceHelper', status: 'available' }],
            },
          },
        })
        .run();

      const hints = collectVocabularyHints(h.db, h.team.id);
      expect(hints).toContain('Cairn Control');
      expect(hints).toContain('cairn-workspace/cairn');
      expect(hints).toContain('Mac-Studio');
      expect(hints).toContain('Ian Studio');
      expect(hints).toContain('VoiceHelper');
    } finally {
      await h.close();
    }
  });

  it('relays POST audio to a capable online runner with hints and logs neither audio nor text', async () => {
    const h = createHarness();
    try {
      const baseUrl = await h.listen();
      const wsBase = baseUrl.replace('http:', 'ws:');
      h.db
        .insert(project)
        .values({
          id: 'proj-cairn',
          teamId: h.team.id,
          name: 'Cairn Web',
          githubRepo: 'cairn-workspace/cairn',
        })
        .run();
      const machineToken = 'cm_test_token_transcribe_6328';
      const { createHash } = await import('node:crypto');
      h.db
        .insert(machine)
        .values({
          id: 'm-voice',
          teamId: h.team.id,
          name: 'Mac mini',
          online: true,
          tokenHash: createHash('sha256').update(machineToken).digest('hex'),
          capabilities: {
            mcpServers: [],
            skills: [],
            computerName: 'Mac mini',
            transcribe: {
              supported: true,
              available: true,
              engine: 'test-engine',
              sampleRate: 16_000,
              streaming: true,
            },
          },
        })
        .run();

      let receivedHints: string[] = [];
      let receivedAudioBytes = 0;
      const secretText = '请把 Cairn Web 的 voice PR 提交到 main';
      const unsub = h.machineHub.subscribeMachine(
        h.team.id,
        'm-voice',
        (ev) => {
          if (ev.type !== 'machine.transcribe.open') return;
          receivedHints = ev.channel.hints;
          const runnerWs = new WebSocket(`${wsBase}/api/machine/transcribe/${ev.channel.id}`, {
            headers: { Authorization: `Bearer ${machineToken}` },
          });
          runnerWs.on('open', () => {
            runnerWs.send(JSON.stringify({ type: 'ready' }));
          });
          runnerWs.on('message', (data, isBinary) => {
            if (isBinary) {
              const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
              receivedAudioBytes += buf.byteLength;
              runnerWs.send(
                JSON.stringify({
                  type: 'partial',
                  stable: '请把 Cairn Web',
                  tentative: ' 的 voice PR',
                }),
              );
              return;
            }
            const msg = JSON.parse(String(data)) as { type?: string };
            if (msg.type === 'commit') {
              runnerWs.send(JSON.stringify({ type: 'final', text: secretText }));
              runnerWs.close();
            }
          });
        },
        () => {},
      );

      const pcm = Buffer.alloc(640, 7);
      const res = await fetch(`${baseUrl}/api/teams/${h.team.id}/transcriptions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-sample-rate': '16000',
          'x-channels': '1',
        },
        body: pcm,
      });
      unsub();

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        text: string;
        machineId: string;
        machineName: string;
        hintsUsed: number;
      };
      expect(body.text).toBe(secretText);
      expect(body.machineId).toBe('m-voice');
      expect(body.machineName).toBe('Mac mini');
      expect(body.hintsUsed).toBeGreaterThan(0);
      expect(receivedHints).toContain('Cairn Web');
      expect(receivedAudioBytes).toBe(640);
      const logText = h.logs.join('\n');
      expect(logText).not.toContain(secretText);
      expect(logText).not.toContain('Cairn Web');
    } finally {
      await h.close();
    }
  });

  it('relays live WebSocket partial and final frames between client and runner', async () => {
    const h = createHarness();
    try {
      const baseUrl = await h.listen();
      const wsBase = baseUrl.replace('http:', 'ws:');
      const machineToken = 'cm_test_token_transcribe_ws_6328';
      const { createHash } = await import('node:crypto');
      h.db
        .insert(machine)
        .values({
          id: 'm-voice-ws',
          teamId: h.team.id,
          name: 'Mac mini',
          online: true,
          tokenHash: createHash('sha256').update(machineToken).digest('hex'),
          capabilities: {
            mcpServers: [],
            skills: [],
            computerName: 'Mac mini',
            transcribe: { supported: true, available: true, sampleRate: 16_000, streaming: true },
          },
        })
        .run();

      const unsub = h.machineHub.subscribeMachine(
        h.team.id,
        'm-voice-ws',
        (ev) => {
          if (ev.type !== 'machine.transcribe.open') return;
          const runnerWs = new WebSocket(`${wsBase}/api/machine/transcribe/${ev.channel.id}`, {
            headers: { Authorization: `Bearer ${machineToken}` },
          });
          runnerWs.on('open', () => runnerWs.send(JSON.stringify({ type: 'ready' })));
          runnerWs.on('message', (data, isBinary) => {
            if (isBinary) {
              runnerWs.send(
                JSON.stringify({ type: 'partial', stable: '把', tentative: ' Cairn 语音输入打开' }),
              );
              return;
            }
            const msg = JSON.parse(String(data)) as { type?: string };
            if (msg.type === 'commit') {
              runnerWs.send(JSON.stringify({ type: 'final', text: '把 Cairn 语音输入打开' }));
              runnerWs.close();
            }
          });
        },
        () => {},
      );

      const sessionRes = await fetch(`${baseUrl}/api/teams/${h.team.id}/transcriptions/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ language: 'zh-CN' }),
      });
      expect(sessionRes.status).toBe(200);
      const session = (await sessionRes.json()) as {
        wsPath: string;
        wsProtocols: string[];
        machineName: string;
      };
      expect(session.machineName).toBe('Mac mini');

      const frames: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        const clientWs = new WebSocket(`${wsBase}${session.wsPath}`, session.wsProtocols);
        clientWs.on('message', (data) => {
          const frame = JSON.parse(String(data)) as Record<string, unknown>;
          frames.push(frame);
          if (frame.type === 'ready') {
            clientWs.send(Buffer.alloc(320, 3));
          } else if (frame.type === 'partial') {
            clientWs.send(JSON.stringify({ type: 'commit' }));
          } else if (frame.type === 'final') {
            clientWs.close();
            resolve();
          }
        });
        clientWs.on('error', reject);
      });
      unsub();

      expect(frames).toContainEqual({
        type: 'partial',
        stable: '把',
        tentative: ' Cairn 语音输入打开',
      });
      expect(frames).toContainEqual({
        type: 'final',
        text: '把 Cairn 语音输入打开',
      });
    } finally {
      await h.close();
    }
  });

  it('forwards model and vocabulary hints on POST /transcriptions for raw PCM and multipart uploads', async () => {
    const h = createHarness();
    try {
      const baseUrl = await h.listen();
      const wsBase = baseUrl.replace('http:', 'ws:');
      const machineToken = 'cm_test_token_transcribe_6328_opts';
      const { createHash } = await import('node:crypto');
      h.db
        .insert(machine)
        .values({
          id: 'm-voice-opts',
          teamId: h.team.id,
          name: 'Mac mini',
          online: true,
          tokenHash: createHash('sha256').update(machineToken).digest('hex'),
          capabilities: {
            mcpServers: [],
            skills: [],
            computerName: 'Mac mini',
            transcribe: {
              supported: true,
              available: true,
              engine: 'test-engine',
              sampleRate: 16_000,
              streaming: true,
              models: [
                {
                  id: 'qwen3-asr-0.6b',
                  label: 'Qwen3-ASR 0.6B',
                  sizeBytes: 600_000_000,
                  languages: 30,
                  vocabulary: true,
                  state: 'ready',
                },
                {
                  id: 'whisper-large-v3-turbo',
                  label: 'Whisper Turbo',
                  sizeBytes: 1_500_000_000,
                  languages: 99,
                  vocabulary: true,
                  state: 'ready',
                },
              ],
            },
          },
        })
        .run();

      const seen: Array<{ model?: string; hints: string[] }> = [];
      const unsub = h.machineHub.subscribeMachine(
        h.team.id,
        'm-voice-opts',
        (ev) => {
          if (ev.type !== 'machine.transcribe.open') return;
          seen.push({ model: ev.channel.model, hints: [...ev.channel.hints] });
          const runnerWs = new WebSocket(`${wsBase}/api/machine/transcribe/${ev.channel.id}`, {
            headers: { Authorization: `Bearer ${machineToken}` },
          });
          runnerWs.on('open', () => {
            runnerWs.send(JSON.stringify({ type: 'ready' }));
          });
          runnerWs.on('message', (data, isBinary) => {
            if (isBinary) return;
            const msg = JSON.parse(String(data)) as { type?: string };
            if (msg.type === 'commit') {
              runnerWs.send(JSON.stringify({ type: 'final', text: 'ok' }));
              runnerWs.close();
            }
          });
        },
        () => {},
      );

      const pcm = Buffer.alloc(640, 5);
      const rawRes = await fetch(`${baseUrl}/api/teams/${h.team.id}/transcriptions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-sample-rate': '16000',
          'x-channels': '1',
          'x-model': 'qwen3-asr-0.6b',
          'x-vocabulary': JSON.stringify(['CairnNSH', 'transcribe-cpp']),
        },
        body: pcm,
      });
      expect(rawRes.status).toBe(200);

      const form = new FormData();
      form.append('audio', new Blob([pcm], { type: 'application/octet-stream' }), 'clip.pcm');
      form.append('model', 'whisper-large-v3-turbo');
      form.append('vocabulary', JSON.stringify(['AutoDream', 'Qwen3-ASR']));
      const multipartRes = await fetch(`${baseUrl}/api/teams/${h.team.id}/transcriptions`, {
        method: 'POST',
        body: form,
      });
      expect(multipartRes.status).toBe(200);
      unsub();

      expect(seen).toHaveLength(2);
      expect(seen[0]?.model).toBe('qwen3-asr-0.6b');
      expect(seen[0]?.hints).toEqual(expect.arrayContaining(['CairnNSH', 'transcribe-cpp']));
      expect(seen[1]?.model).toBe('whisper-large-v3-turbo');
      expect(seen[1]?.hints).toEqual(expect.arrayContaining(['AutoDream', 'Qwen3-ASR']));
    } finally {
      await h.close();
    }
  });

  it('rejects malformed vocabulary payloads on POST /transcriptions', async () => {
    const h = createHarness();
    try {
      const baseUrl = await h.listen();
      const pcm = Buffer.alloc(320, 1);
      const res = await fetch(`${baseUrl}/api/teams/${h.team.id}/transcriptions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-sample-rate': '16000',
          'x-channels': '1',
          'x-vocabulary': '{not-json-array',
        },
        body: pcm,
      });
      expect(res.status).toBe(400);
    } finally {
      await h.close();
    }
  });
});
