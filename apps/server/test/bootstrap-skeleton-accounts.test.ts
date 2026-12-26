import { describe, expect, test } from 'vitest';
import { bootServer, insertMachine } from './helpers.js';

const accounts = {
  claude: {
    activeAccountId: 'acct-1',
    accounts: [{ id: 'acct-1', label: 'Owner', state: 'signed-in' as const, paused: false }],
  },
};

describe('GET /api/bootstrap?mode=skeleton machine capabilities', () => {
  test('keeps the accounts snapshot a client reads to settle its lists', async () => {
    const s = bootServer();
    insertMachine(s, {
      name: 'runner-accounts',
      capabilities: {
        osPlatform: 'darwin',
        arch: 'arm64',
        mcpServers: ['mcp-a'],
        skills: ['skill-a'],
        accounts,
      },
    });

    const res = await s.app.request(`/api/bootstrap?teamId=${s.team.id}&mode=skeleton`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      machines: {
        name: string;
        capabilities?: { accounts?: unknown; mcpServers: string[]; skills: string[] } | null;
      }[];
    };
    const machine = body.machines.find((m) => m.name === 'runner-accounts');
    expect(machine?.capabilities?.accounts).toEqual(accounts);
    expect(machine?.capabilities?.mcpServers).toEqual([]);
    expect(machine?.capabilities?.skills).toEqual([]);
  });
});
