import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineAccountEntry } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { selectCoordinatorAccount } from '../src/services/coordinator/coordinator-account.js';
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
  for (const entry of accounts) {
    mkdirSync(join(s.homeDir, 'accounts', 'codebuddy', entry.id), { recursive: true });
  }
  return s;
}

function codebuddy(extra: Partial<MachineAccountEntry>): MachineAccountEntry {
  return { id: 'acct-cb', label: 'CodeBuddy', state: 'signed-in', paused: false, ...extra };
}

function select(s: TestServer, model: string, now: number) {
  return selectCoordinatorAccount(
    { db: s.db, homeDir: s.homeDir, dataDir: s.dataDir },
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

  test('the free model quota hold does not stop the paid model', () => {
    const now = Date.now();
    const s = seedCodebuddy([
      codebuddy({ groupHolds: { free: { limitedUntil: now + HOUR_MS, cooldownUntil: now } } }),
    ]);
    expect(select(s, 'hy4flash', now).kind).toBe('selected');
    expect(select(s, 'hy4flash-free', now)).toMatchObject({
      kind: 'exhausted',
      retryAt: now + HOUR_MS,
    });
  });

  test('a real account-wide quota hold is still exhausted with its reset time', () => {
    const now = Date.now();
    const s = seedCodebuddy([codebuddy({ limitedUntil: now + HOUR_MS })]);
    expect(select(s, 'hy4flash', now)).toMatchObject({ kind: 'exhausted', retryAt: now + HOUR_MS });
  });
});
