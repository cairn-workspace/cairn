import type { TopModel } from '@cairn/shared';
import { QueryClient } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { saveFrequentModels } from '../src/api/frequent-models.js';

vi.mock('../src/api/client.js', () => ({ api: { put: vi.fn(), get: vi.fn() } }));

const A: TopModel = { provider: 'devin', modelId: 'swe-2-1-medium', thinkingLevel: null };
const B: TopModel = { provider: 'antigravity', modelId: 'gemini-4-carbon', thinkingLevel: null };

test('two quick Settings saves run one after another with the version the previous one returned', async () => {
  let version = 1;
  let models: TopModel[] = [];
  const versions: (number | null)[] = [];
  vi.mocked(api.put).mockImplementation((async (_path: string, body: unknown) => {
    const next = body as { models: TopModel[]; updatedAt: number | null };
    versions.push(next.updatedAt);
    if (next.updatedAt !== version) throw new Error('409 stale');
    models = next.models;
    version += 1;
    return { models, updatedAt: version };
  }) as typeof api.put);
  const client = new QueryClient();
  const key = ['frequent-models', 'team-quick-saves'];
  client.setQueryData(key, { models, updatedAt: version });

  const first = saveFrequentModels(client, key, 'team-quick-saves', [A]);
  const second = saveFrequentModels(client, key, 'team-quick-saves', [A, B]);
  await Promise.all([first, second]);

  expect(models).toEqual([A, B]);
  expect(versions).toEqual([1, 2]);
});

test('uses a newer cached updatedAt after an external update and recovers after a 409', async () => {
  let version = 1;
  let models: TopModel[] = [];
  const versions: (number | null)[] = [];
  vi.mocked(api.put).mockImplementation((async (_path: string, body: unknown) => {
    const next = body as { models: TopModel[]; updatedAt: number | null };
    versions.push(next.updatedAt);
    if (next.updatedAt !== version) throw new Error('409 stale');
    models = next.models;
    version += 1;
    return { models, updatedAt: version };
  }) as typeof api.put);

  const client = new QueryClient();
  const teamId = 'team-external-update';
  const key = ['frequent-models', teamId];
  client.setQueryData(key, { models, updatedAt: version });

  const first = await saveFrequentModels(client, key, teamId, [A]);
  client.setQueryData(key, first);

  version = 5;
  await expect(saveFrequentModels(client, key, teamId, [A, B])).rejects.toThrow('409 stale');

  client.setQueryData(key, { models: [A], updatedAt: 5 });
  const recovered = await saveFrequentModels(client, key, teamId, [A, B]);

  expect(recovered).toEqual({ models: [A, B], updatedAt: 6 });
  expect(versions).toEqual([1, 2, 5]);
});

test('queued save prefers a newer cached updatedAt over an older in-flight saved envelope', async () => {
  const versions: (number | null)[] = [];
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let call = 0;
  vi.mocked(api.put).mockImplementation((async (_path: string, body: unknown) => {
    call += 1;
    const next = body as { models: TopModel[]; updatedAt: number | null };
    versions.push(next.updatedAt);
    if (call === 1) {
      markFirstStarted();
      await firstGate;
      return { models: next.models, updatedAt: 2 };
    }
    return { models: next.models, updatedAt: (next.updatedAt ?? 0) + 1 };
  }) as typeof api.put);

  const client = new QueryClient();
  const teamId = 'team-queued-external-update';
  const key = ['frequent-models', teamId];
  client.setQueryData(key, { models: [], updatedAt: null });

  const first = saveFrequentModels(client, key, teamId, [A]);
  const second = saveFrequentModels(client, key, teamId, [A, B]);

  await firstStarted;
  client.setQueryData(key, { models: [A], updatedAt: 5 });
  releaseFirst();

  const [, secondResult] = await Promise.all([first, second]);
  expect(secondResult).toEqual({ models: [A, B], updatedAt: 6 });
  expect(versions).toEqual([null, 5]);
});
