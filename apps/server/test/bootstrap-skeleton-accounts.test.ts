import { describe, expect, test } from 'vitest';
import { bootServer, insertMachine } from './helpers.js';

const accounts = {
  claude: {
    activeAccountId: 'acct-1',
    accounts: [{ id: 'acct-1', label: 'Owner', state: 'signed-in' as const, paused: false }],
  },
};

const probedAt = 1_798_700_000_000;
const heavyModels = [
  { id: 'model-a', name: 'Model A' },
  { id: 'model-b', name: 'Model B' },
];

describe('GET /api/bootstrap?mode=skeleton machine capabilities', () => {
  test('keeps accounts and lightweight runtime metadata across macOS, Linux, and Windows while stripping heavy fields', async () => {
    const s = bootServer();
    insertMachine(s, {
      name: 'runner-macos',
      capabilities: {
        osPlatform: 'darwin',
        arch: 'arm64',
        mcpServers: ['mcp-mac'],
        skills: ['skill-mac'],
        machineTools: [{ name: 'browser_navigate', inputSchema: {}, ready: true }],
        desktop: { ready: true, screenLocked: false },
        cleanup: [{ id: 'worktrees', sizeMb: 512 }],
        transcribe: { supported: true, engine: 'whisper', available: true },
        tts: { supported: true, available: true },
        runtimes: [
          {
            runtime: 'antigravity',
            installState: 'available',
            version: '1.6.7',
            installable: true,
            authState: 'logged_in',
            models: heavyModels,
            probedAt,
          },
        ],
        acp: {
          agents: [
            {
              id: 'doubao',
              name: 'Doubao',
              status: 'available',
              models: heavyModels,
            },
          ],
        },
        accounts,
      },
    });
    insertMachine(s, {
      name: 'runner-linux',
      capabilities: {
        osPlatform: 'linux',
        osDistribution: 'ubuntu',
        osVersion: '24.04',
        arch: 'x64',
        mcpServers: ['mcp-linux'],
        skills: ['skill-linux'],
        desktop: { ready: false, reason: 'no-display' },
        runtimes: [
          {
            runtime: 'codex',
            installState: 'available',
            version: '0.180.0',
            installable: true,
            authState: 'logged_in',
            models: heavyModels,
            probedAt,
          },
        ],
      },
    });
    insertMachine(s, {
      name: 'runner-windows',
      capabilities: {
        osPlatform: 'windows',
        osVersion: '11',
        arch: 'x64',
        mcpServers: ['mcp-win'],
        skills: ['skill-win'],
        runtimes: [
          {
            runtime: 'claude',
            installState: 'available',
            version: '2.1.358',
            installable: true,
            authState: 'unknown',
            models: heavyModels,
            probedAt,
          },
        ],
      },
    });

    const res = await s.app.request(`/api/bootstrap?teamId=${s.team.id}&mode=skeleton`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      machines: {
        name: string;
        capabilities?: {
          osVersion?: string;
          desktop?: { ready: boolean; reason?: string };
          cleanup?: unknown[];
          transcribe?: { supported: boolean };
          tts?: { supported: boolean };
          runtimes?: Array<{ runtime: string; installState: string; models?: unknown }>;
          acp?: { agents: Array<{ id: string; status: string; models?: unknown }> };
          accounts?: unknown;
          mcpServers: string[];
          skills: string[];
          machineTools?: unknown;
        } | null;
      }[];
    };

    const mac = body.machines.find((m) => m.name === 'runner-macos');
    expect(mac?.capabilities?.accounts).toEqual(accounts);
    expect(mac?.capabilities?.desktop).toEqual({ ready: true, screenLocked: false });
    expect(mac?.capabilities?.cleanup).toEqual([{ id: 'worktrees', sizeMb: 512 }]);
    expect(mac?.capabilities?.transcribe).toMatchObject({ supported: true });
    expect(mac?.capabilities?.tts).toMatchObject({ supported: true });
    expect(mac?.capabilities?.runtimes).toEqual([
      {
        runtime: 'antigravity',
        installState: 'available',
        version: '1.6.7',
        installable: true,
        authState: 'logged_in',
        probedAt,
      },
    ]);
    expect(mac?.capabilities?.runtimes?.[0]?.models).toBeUndefined();
    expect(mac?.capabilities?.acp).toEqual({
      agents: [{ id: 'doubao', name: 'Doubao', status: 'available' }],
    });
    expect(mac?.capabilities?.mcpServers).toEqual([]);
    expect(mac?.capabilities?.skills).toEqual([]);
    expect(mac?.capabilities?.machineTools).toBeUndefined();

    const linux = body.machines.find((m) => m.name === 'runner-linux');
    expect(linux?.capabilities?.osVersion).toBe('24.04');
    expect(linux?.capabilities?.desktop).toEqual({ ready: false, reason: 'no-display' });
    expect(linux?.capabilities?.runtimes).toEqual([
      {
        runtime: 'codex',
        installState: 'available',
        version: '0.180.0',
        installable: true,
        authState: 'logged_in',
        probedAt,
      },
    ]);
    expect(linux?.capabilities?.mcpServers).toEqual([]);
    expect(linux?.capabilities?.skills).toEqual([]);

    const win = body.machines.find((m) => m.name === 'runner-windows');
    expect(win?.capabilities?.osVersion).toBe('11');
    expect(win?.capabilities?.runtimes).toEqual([
      {
        runtime: 'claude',
        installState: 'available',
        version: '2.1.358',
        installable: true,
        authState: 'unknown',
        probedAt,
      },
    ]);
    expect(win?.capabilities?.mcpServers).toEqual([]);
    expect(win?.capabilities?.skills).toEqual([]);
  });
});
