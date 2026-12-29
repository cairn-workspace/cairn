import { describe, expect, test } from 'vitest';
import { createCairnApiClient } from '../src/protocol/client-api/client.js';
import { CAIRN_API_OPS } from '../src/protocol/client-api/index.js';

describe('bootstrap.get mode parameter (#7213)', () => {
  test('omits query string by default and forwards mode=skeleton and teamId when provided', async () => {
    const calls: Array<{ method: string; path: string }> = [];
    const client = createCairnApiClient(
      async <T = unknown>(method: string, path: string): Promise<T> => {
        calls.push({ method, path });
        return {} as T;
      },
    );

    await client.bootstrap.get();
    await client.bootstrap.get({ mode: 'skeleton' });
    await client.bootstrap.get({ mode: 'full', teamId: 'team-42' });

    expect(calls).toEqual([
      { method: 'GET', path: '/api/bootstrap' },
      { method: 'GET', path: '/api/bootstrap?mode=skeleton' },
      { method: 'GET', path: '/api/bootstrap?teamId=team-42&mode=full' },
    ]);
  });

  test('exposes optional mode and teamId query params on bootstrap.get op', () => {
    const op = CAIRN_API_OPS.find((item) => item.id === 'bootstrap.get');
    expect(op).toBeDefined();
    expect(op?.params.mode).toMatchObject({
      in: 'query',
      type: 'string',
      required: false,
      cliFlag: 'mode',
    });
    expect(op?.params.teamId).toMatchObject({
      in: 'query',
      type: 'string',
      required: false,
      cliFlag: 'team',
    });
  });
});
