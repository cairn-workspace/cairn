import { hc } from 'hono/client';
import { describe, expect, test } from 'vitest';
import { type AppType, createRoutes } from '../src/routes/index.js';

describe('server routes AppType export', () => {
  test('exports AppType usable with Hono typed RPC client', () => {
    const client = hc<AppType>('http://127.0.0.1:0');
    const url = client.api.teams[':id'].providers[':pid'].$url({
      param: { id: 'default', pid: 'p1' },
    });
    expect(typeof createRoutes).toBe('function');
    expect(url.pathname).toBe('/api/teams/default/providers/p1');
  });
});
