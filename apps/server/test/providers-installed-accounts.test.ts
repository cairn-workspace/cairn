import { afterEach, describe, expect, test } from 'vitest';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s164e-providers';
const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

describe('s164e: online runner with installed devin/antigravity exposes vendor account slots', () => {
  test('GET /api/teams/:id/machines synthesizes capabilities.accounts slots for installed devin and antigravity when daemon has not yet sent accounts', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const runnerId = insertMachine(s, {
      name: 's164b-linux-runner',
      kind: 'remote',
      capabilities: {
        mcpServers: [],
        skills: [],
        devin: { installed: true, version: '0.1.0' },
        antigravity: { installed: true, version: '0.2.0' },
      },
    });

    const res = await s.app.request(`/api/teams/${s.team.id}/machines`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const machines = (await res.json()) as Array<{
      id: string;
      enabledRuntimes?: string[];
      capabilities?: {
        accounts?: {
          devin?: { activeAccountId: string | null; accounts: unknown[] };
          antigravity?: { activeAccountId: string | null; accounts: unknown[] };
        };
      };
    }>;
    const runner = machines.find((m) => m.id === runnerId);
    expect(runner).toBeDefined();
    expect(runner?.enabledRuntimes).toContain('devin');
    expect(runner?.enabledRuntimes).toContain('antigravity');
    expect(runner?.capabilities?.accounts?.devin).toEqual({
      activeAccountId: null,
      accounts: [],
    });
    expect(runner?.capabilities?.accounts?.antigravity).toEqual({
      activeAccountId: null,
      accounts: [],
    });
  });
});
