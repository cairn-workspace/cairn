import type { MachineAccountEntry } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { selectCoordinatorAccount } from '../src/runtime/coordinator/coordinator-account.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

const HOUR_MS = 60 * 60 * 1000;

function seedCodebuddy(accounts: MachineAccountEntry[]): TestServer {
  const s = bootServer({ authToken: 'owner-token-coordinator-not-quota' });
  disposables.push(() => s.dispose());
  insertMachine(s, {
    name: 'tw-dev',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      accounts: { codebuddy: { activeAccountId: accounts[0]?.id ?? null, accounts } },
    },
  });
  return s;
}

function codebuddy(extra: Partial<MachineAccountEntry>): MachineAccountEntry {
  return { id: 'acct-cb', label: 'CodeBuddy', state: 'signed-in', paused: false, ...extra };
}

function select(s: TestServer, model: string, now: number) {
  return selectCoordinatorAccount(
    { db: s.db, homeDir: undefined },
    { teamId: s.team.id, runtime: 'codebuddy', model, now },
  );
}

describe('the Coordinator account pool says exhausted only for quota', () => {
  test('an account whose sign-in probe was inconclusive still runs the Coordinator', () => {
    const now = Date.now();
    const s = seedCodebuddy([codebuddy({ state: 'unknown' })]);
    expect(select(s, 'hy4flash', now).kind).toBe('selected');
  });

  test('an account that is signed out is not reported as quota exhaustion', () => {
    const now = Date.now();
    const s = seedCodebuddy([codebuddy({ state: 'signed-out' })]);
    expect(select(s, 'hy4flash', now).kind).not.toBe('exhausted');
  });

  test('a stored quota hold on codebuddy does not hold a turn back', () => {
    const now = Date.now();
    const s = seedCodebuddy([codebuddy({ state: 'limited', limitedUntil: now + HOUR_MS })]);
    expect(select(s, 'hy4flash', now).kind).toBe('selected');
  });

  test('a real account-wide quota hold on codex is still exhausted with its reset time', () => {
    const now = Date.now();
    const s = bootServer({ authToken: 'owner-token-coordinator-not-quota-codex' });
    disposables.push(() => s.dispose());
    insertMachine(s, {
      name: 'tw-dev',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: 6,
        accounts: {
          codex: {
            activeAccountId: 'acct-codex',
            accounts: [
              {
                id: 'acct-codex',
                label: 'Codex',
                state: 'limited',
                paused: false,
                limitedUntil: now + HOUR_MS,
              },
            ],
          },
        },
      },
    });
    expect(
      selectCoordinatorAccount(
        { db: s.db, homeDir: undefined },
        { teamId: s.team.id, runtime: 'codex', model: 'gpt-5.4', now },
      ),
    ).toMatchObject({ kind: 'exhausted', retryAt: now + HOUR_MS });
  });
});
