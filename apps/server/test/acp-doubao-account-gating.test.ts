import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { listRoutingSettings } from '../src/services/providers/routing-rules.js';
import { listLiveModelCatalog } from '../src/services/providers/top-models.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

function acpCaps(
  agentId: string,
  agentName: string,
  models: { id: string; name: string }[],
  accounts?: Record<string, unknown>,
) {
  return {
    mcpServers: [],
    skills: [],
    acp: {
      agents: [
        {
          id: agentId,
          name: agentName,
          status: 'available' as const,
          source: 'auto' as const,
          models,
        },
      ],
    },
    ...(accounts !== undefined ? { accounts } : {}),
  };
}

const DOUBAO_MODELS = [
  { id: '9', name: 'Auto' },
  { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo' },
];

describe('ACP vendor account gating for Doubao', () => {
  test('unimported detected Doubao account is not runnable, not default coordinator, and excluded from live runnable catalog', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const id = insertMachine(s, { name: 'macbook-air', kind: 'local' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: acpCaps('doubao', '豆包 (Doubao)', DOUBAO_MODELS, {
          doubao: {
            activeAccountId: null,
            accounts: [],
            canSignIn: true,
            detected: { identity: 'ID 12345' },
          },
        }),
      })
      .where(eq(machineTable.id, id))
      .run();

    const sources = getModelSources({ db: s.db }, s.team.id).sources;
    const doubao = sources.find((src) => src.provider === 'acp:doubao');
    expect(doubao?.runnable).toBe(false);
    expect(doubao?.account).toBeUndefined();
    expect(listRoutingSettings(s.db, s.team.id).coordinatorDefault).toEqual({
      reason: 'none',
      provider: null,
      modelId: null,
    });
    expect(
      listLiveModelCatalog(s.db, s.team.id, { runnableOnly: true }).sources.some(
        (src) => src.provider === 'acp:doubao',
      ),
    ).toBe(false);
  });

  test('signed-in Doubao account marks acp:doubao runnable with account metadata and allows default coordinator routing', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const id = insertMachine(s, { name: 'macbook-air', kind: 'local' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: acpCaps('doubao', '豆包 (Doubao)', DOUBAO_MODELS, {
          doubao: {
            activeAccountId: 'acct-1',
            accounts: [{ id: 'acct-1', label: '豆包', identity: 'ID 12345', state: 'signed-in' }],
            canSignIn: true,
          },
        }),
      })
      .where(eq(machineTable.id, id))
      .run();

    const sources = getModelSources({ db: s.db }, s.team.id).sources;
    const doubao = sources.find((src) => src.provider === 'acp:doubao');
    expect(doubao?.runnable).toBe(true);
    expect(doubao?.account).toMatchObject({ id: 'acct-1', state: 'signed-in' });
    expect(listRoutingSettings(s.db, s.team.id).coordinatorDefault).toEqual({
      reason: 'acp',
      provider: 'acp:doubao',
      modelId: '9',
    });
    expect(
      listLiveModelCatalog(s.db, s.team.id, { runnableOnly: true }).sources.some(
        (src) => src.provider === 'acp:doubao',
      ),
    ).toBe(true);
  });

  test('signed-out Doubao account is not runnable and not picked as default coordinator', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const id = insertMachine(s, { name: 'macbook-air', kind: 'local' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: acpCaps('doubao', '豆包 (Doubao)', DOUBAO_MODELS, {
          doubao: {
            activeAccountId: 'acct-1',
            accounts: [{ id: 'acct-1', label: '豆包', identity: 'ID 12345', state: 'signed-out' }],
            canSignIn: true,
          },
        }),
      })
      .where(eq(machineTable.id, id))
      .run();

    const doubao = getModelSources({ db: s.db }, s.team.id).sources.find(
      (src) => src.provider === 'acp:doubao',
    );
    expect(doubao?.runnable).toBe(false);
    expect(listRoutingSettings(s.db, s.team.id).coordinatorDefault).toEqual({
      reason: 'none',
      provider: null,
      modelId: null,
    });
  });

  test('auto-discovered non-account ACP agents and Doubao without accounts slot stay fail-closed, while config ACP agents are runnable', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const kiroAutoId = insertMachine(s, { name: 'kiro-auto-runner' });
    const kiroConfigId = insertMachine(s, { name: 'kiro-config-runner' });
    const legacyId = insertMachine(s, { name: 'legacy-doubao-runner' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: acpCaps('kiro', 'Kiro CLI', [{ id: 'default', name: 'Kiro' }]),
      })
      .where(eq(machineTable.id, kiroAutoId))
      .run();
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: {
          mcpServers: [],
          skills: [],
          acp: {
            agents: [
              {
                id: 'kiro-custom',
                name: 'Kiro Custom',
                status: 'available',
                source: 'config',
                models: [{ id: 'default', name: 'Kiro Custom' }],
              },
            ],
          },
        },
      })
      .where(eq(machineTable.id, kiroConfigId))
      .run();
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: acpCaps('doubao', '豆包 (Doubao)', DOUBAO_MODELS),
      })
      .where(eq(machineTable.id, legacyId))
      .run();

    const sources = getModelSources({ db: s.db }, s.team.id).sources;
    expect(sources.find((src) => src.provider === 'acp:kiro')?.runnable).toBe(false);
    expect(sources.find((src) => src.provider === 'acp:kiro-custom')?.runnable).toBe(true);
    expect(sources.find((src) => src.provider === 'acp:doubao')?.runnable).toBe(false);
  });
});
