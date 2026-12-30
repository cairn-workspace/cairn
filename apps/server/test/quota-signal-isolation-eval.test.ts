import {
  type MachineAccountEntry,
  type MachineCapabilities,
  parseStoredCapabilities,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { providerFailureEvidenceOf } from '../src/routes/oar-streams/provider-failure.js';
import {
  chooseRunnerVendorAccount,
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
} from '../src/services/machines/runner-account-eligibility.js';
import { retireRunnerAccountOnQuota } from '../src/services/providers/account-switch-effects.js';

const NOW = 1_750_000_000_000;

function makeAccount(id: string): MachineAccountEntry {
  return {
    id,
    label: id,
    plan: 'Google AI Pro',
    state: 'signed-in',
    paused: false,
    weight: 1,
  };
}

describe('issue #8150 L3: Antigravity 3p quota signal switches 3p peer without poisoning Gemini', () => {
  test('parses Resets-in structured rate_limited event, isolates hold to groupHolds["3p"], and keeps Gemini eligible', () => {
    const db = openDbWithHandle(':memory:').db;
    db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: NOW }).run();

    const a1 = makeAccount('acct_3p_hit');
    const a2 = makeAccount('acct_3p_peer');
    const caps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      accounts: {
        antigravity: {
          activeAccountId: a1.id,
          routingMode: 'balanced',
          accounts: [a1, a2],
        },
      },
    };
    db.insert(machine)
      .values({
        id: 'm1',
        teamId: 't1',
        name: 'mac',
        online: true,
        capabilities: caps,
        createdAt: NOW,
      } as typeof machine.$inferInsert)
      .run();

    const rawText =
      '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h26m51s.';
    const expectedResetsAt = NOW + (3 * 3600 + 26 * 60 + 51) * 1000;
    const evidence = providerFailureEvidenceOf(
      {
        event: 'rate_limited',
        failure: 'rate_limited',
        vendor: 'antigravity',
        quotaGroup: '3p',
        message: rawText,
      },
      NOW,
    );
    expect(evidence.failure).toBe('rate_limited');
    expect(evidence.resetsAt).toBe(expectedResetsAt);

    const sent: unknown[] = [];
    retireRunnerAccountOnQuota(
      {
        db,
        hub: { publish: () => {} } as never,
        machineHub: {
          sendToMachine: (_m: string, payload: unknown) => {
            sent.push(payload);
            return true;
          },
        } as never,
      },
      {
        machineRow: db.select().from(machine).all()[0]!,
        caps,
        vendor: 'antigravity',
        fromAccountId: a1.id,
        nextAccount: a2,
        model: 'uncatalogued-third-party-alias',
        quotaGroup: '3p',
        resetsAt: expectedResetsAt,
        now: NOW,
      },
    );

    const updatedCaps = parseStoredCapabilities(db.select().from(machine).all()[0]!.capabilities);
    const updatedVendor = updatedCaps?.accounts?.antigravity;
    const updatedA1 = updatedVendor?.accounts.find((a) => a.id === a1.id);
    expect(updatedA1).toBeDefined();
    expect(updatedA1?.state).toBe('signed-in');
    expect(updatedA1?.limitedUntil).toBeUndefined();
    expect(updatedA1?.groupHolds?.['3p']?.limitedUntil).toBe(expectedResetsAt);
    expect(updatedA1?.groupHolds?.gemini).toBeUndefined();

    expect(
      isRunnerVendorAccountQuotaBlocked(updatedA1!, NOW, {
        vendor: 'antigravity',
        model: 'claude-sonnet-4-6',
      }),
    ).toBe(true);
    expect(
      isRunnerVendorAccountUsable(updatedA1!, NOW, {
        vendor: 'antigravity',
        model: 'gemini-3.1-pro',
      }),
    ).toBe(true);

    const nextClaude = chooseRunnerVendorAccount(updatedVendor, {
      now: NOW,
      scope: { vendor: 'antigravity', model: 'claude-sonnet-4-6' },
      role: 'worker',
      machineId: 'm1',
    });
    expect(nextClaude?.id).toBe(a2.id);
  });
});
