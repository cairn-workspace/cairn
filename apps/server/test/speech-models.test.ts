import type { MachineSpeechModel, MachineStreamEvent } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import { markPresence } from '../src/services/machines/machines.js';
import {
  collectVocabularyHints,
  selectCapableRunner,
} from '../src/services/machines/transcribe-gateway.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

const OWNER = { authorization: 'Bearer owner-token' };

const speech = (id: string, state: MachineSpeechModel['state']): MachineSpeechModel => ({
  id,
  label: id,
  sizeBytes: 1_000,
  languages: 30,
  vocabulary: true,
  state,
});

const capabilities = (...models: MachineSpeechModel[]) => ({
  mcpServers: [],
  skills: [],
  transcribe: {
    supported: true as const,
    available: models.some((model) => model.state === 'ready'),
    models,
  },
});

function boot() {
  const s = bootServer({ authToken: 'owner-token' });
  servers.push(s);
  const machineId = insertMachine(s, {
    name: 'mini',
    capabilities: capabilities(speech('qwen3', 'absent'), speech('sense', 'ready')),
  });
  return { s, machineId };
}

describe('speech models on a machine', () => {
  test('the owner installs and removes a listed model on an online machine', async () => {
    const { s, machineId } = boot();
    const ask = (method: string, model: string, headers: Record<string, string> = OWNER) =>
      s.app.request(`/api/machines/${machineId}/speech-models/${model}`, { method, headers });

    expect([401, 403]).toContain((await ask('POST', 'qwen3', {})).status);
    expect((await ask('POST', 'unknown')).status).toBe(404);
    expect((await ask('POST', 'qwen3')).status).toBe(409);

    const frames: MachineStreamEvent[] = [];
    const leave = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => frames.push(ev));
    expect((await ask('POST', 'qwen3')).status).toBe(202);
    expect((await ask('DELETE', 'sense')).status).toBe(202);
    leave();
    expect(frames.filter((frame) => frame.type === 'machine.speech_model')).toEqual([
      { type: 'machine.speech_model', modelId: 'qwen3', action: 'install' },
      { type: 'machine.speech_model', modelId: 'sense', action: 'remove' },
    ]);
  });

  test('download progress reaches clients as it changes', () => {
    const { s, machineId } = boot();
    const facets: string[] = [];
    s.hub.subscribe(s.team.id, {
      send: async (event) => {
        facets.push(JSON.stringify(event));
      },
    });
    const deps = {
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    };
    const report = (progress: number) =>
      markPresence(deps, machineId, {
        capabilities: capabilities({ ...speech('qwen3', 'downloading'), progress }),
      });
    report(0.1);
    report(0.1);
    report(0.2);
    expect(facets.filter((event) => event.includes('speech'))).toHaveLength(2);
  });

  test('a session goes only to a machine where the chosen model is ready, with the taught words', () => {
    const { s, machineId } = boot();
    const hub = new MachineWakeHub();
    const leave = hub.subscribeMachine(s.team.id, machineId, () => {});
    const chosen = (model?: string) =>
      selectCapableRunner(s.db, hub, s.team.id, undefined, model)?.id ?? null;
    expect(chosen()).toBe(machineId);
    expect(chosen('sense')).toBe(machineId);
    expect(chosen('qwen3')).toBeNull();
    leave();
    expect(collectVocabularyHints(s.db, s.team.id, ['Paseo', 'paseo'])[0]).toBe('Paseo');
    expect(
      collectVocabularyHints(s.db, s.team.id, ['Paseo', 'paseo']).filter(
        (word) => word.toLowerCase() === 'paseo',
      ),
    ).toHaveLength(1);
  });
});
