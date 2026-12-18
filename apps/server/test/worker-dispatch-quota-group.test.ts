import { afterEach, describe, expect, test } from 'vitest';
import { resolveOarWorkerRunner } from '../src/services/oar-worker-dispatch.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

const HOUR_MS = 60 * 60 * 1000;

function bootWithHeldThirdPartyGroup(): { s: TestServer; machineId: string } {
  const s = bootServer({ authToken: 'owner-token-worker-quota-group' });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, {
    name: 'tw-dev',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: {
        antigravity: {
          activeAccountId: 'acct-a',
          accounts: [
            {
              id: 'acct-a',
              label: 'A',
              state: 'signed-in',
              paused: false,
              groupHolds: {
                '3p': {
                  limitedUntil: Date.now() + 2 * HOUR_MS,
                  cooldownUntil: Date.now() + 5 * HOUR_MS,
                },
              },
            },
          ],
        },
      },
    },
  });
  disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
  return { s, machineId };
}

describe('worker dispatch reads the quota hold of the model quota group', () => {
  test('a Gemini worker still goes to the account whose third-party group is cooling down', () => {
    const { s, machineId } = bootWithHeldThirdPartyGroup();
    const runner = resolveOarWorkerRunner(
      { db: s.db, machineHub: s.machineHub, teamId: s.team.id },
      undefined,
      { runtime: 'antigravity', model: 'gemini-4-hydrogen', requiredCapabilities: null },
    );
    expect(runner.id).toBe(machineId);
  });

  test('a Claude worker is refused as rate limited by the same account', () => {
    const { s } = bootWithHeldThirdPartyGroup();
    expect(() =>
      resolveOarWorkerRunner({ db: s.db, machineHub: s.machineHub, teamId: s.team.id }, undefined, {
        runtime: 'antigravity',
        model: 'claude-sonnet-5-5',
        requiredCapabilities: null,
      }),
    ).toThrow(/rate limited/);
  });

  test('a Gemini worker is accepted on the single paused account of the prod machine', () => {
    const s = bootServer({ authToken: 'owner-token-worker-paused-account' });
    disposables.push(() => s.dispose());
    const now = Date.now();
    const window = (id: string, usedPercent: number, group: string, resetsAt?: string) => ({
      name: id,
      id,
      scope: { kind: 'models' as const, name: group },
      usedPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
    const reset = new Date(now + 4 * 24 * HOUR_MS).toISOString();
    const machineId = insertMachine(s, {
      name: 'tw-dev',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: 6,
        antigravity: { installed: true, authenticated: true },
        accounts: {
          antigravity: {
            activeAccountId: 'acct_645c7cfe660a',
            scope: 'single_account',
            accounts: [
              {
                id: 'acct_645c7cfe660a',
                label: 'Antigravity',
                state: 'signed-in',
                paused: true,
                usage: {
                  updatedAt: now,
                  windows: [
                    window('gemini-weekly', 37.8, 'Gemini Models', reset),
                    window('gemini-5h', 2.6, 'Gemini Models', reset),
                    window('3p-weekly', 100, 'Claude and GPT models', reset),
                    window('3p-5h', 0, 'Claude and GPT models'),
                  ],
                },
              },
            ],
          },
        },
      },
    });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    const deps = { db: s.db, machineHub: s.machineHub, teamId: s.team.id };

    expect(
      resolveOarWorkerRunner(deps, undefined, {
        runtime: 'antigravity',
        model: 'gemini-4-hydrogen',
        requiredCapabilities: null,
      }).id,
    ).toBe(machineId);
    expect(() =>
      resolveOarWorkerRunner(deps, undefined, {
        runtime: 'antigravity',
        model: 'claude-sonnet-5-5',
        requiredCapabilities: null,
      }),
    ).toThrow(/rate limited/);
  });
});
