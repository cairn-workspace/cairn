import type { MachineAccountEntry, MachineVendorAccounts } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  clearAccountModelIneligibility,
  isAccountModelIneligible,
  isModelConfirmationMismatchError,
  markAccountModelIneligible,
} from '../src/services/machines/account-model-ineligibility.js';
import { pruneAccountRoutingCursors } from '../src/services/machines/account-pool-routing.js';
import {
  chooseRunnerVendorAccount,
  resolveNextRunnerVendorAccount,
} from '../src/services/machines/runner-account-eligibility.js';

function acct(id: string, extra: Partial<MachineAccountEntry> = {}): MachineAccountEntry {
  return {
    id,
    label: id,
    state: 'signed-in',
    paused: false,
    ...extra,
  };
}

describe('issue #7779: model-tier failover eligibility and null-quota worker spreading', () => {
  afterEach(() => {
    clearAccountModelIneligibility();
    for (const id of ['acct-pro-1', 'acct-free', 'acct-pro-2', 'acct-pro-3', 'acct-pro-4']) {
      pruneAccountRoutingCursors('mach-1', 'antigravity', id);
    }
  });

  test('detects model confirmation mismatch payloads and marks only (accountId, model) ineligible', () => {
    expect(
      isModelConfirmationMismatchError({
        code: 'model_confirmation_failed',
        reason: 'model_mismatch',
        message:
          'could not confirm model gemini-pro-orchestrator-neon (native model=gemini-helium)',
      }),
    ).toBe(true);
    expect(
      isModelConfirmationMismatchError({
        message: 'Antigravity could not confirm model gemini-pro-orchestrator-neon',
      }),
    ).toBe(true);
    expect(isModelConfirmationMismatchError({ code: 'rate_limited', message: '429' })).toBe(false);

    const now = Date.now();
    const vendorAccounts: MachineVendorAccounts = {
      activeAccountId: 'acct-pro-1',
      accounts: [acct('acct-pro-1'), acct('acct-free'), acct('acct-pro-2')],
    };

    markAccountModelIneligible({
      machineId: 'mach-1',
      vendor: 'antigravity',
      accountId: 'acct-free',
      model: 'gemini-pro-orchestrator-neon',
      now,
    });

    expect(
      isAccountModelIneligible({
        machineId: 'mach-1',
        vendor: 'antigravity',
        accountId: 'acct-free',
        model: 'gemini-pro-orchestrator-neon',
        now,
      }),
    ).toBe(true);
    expect(
      isAccountModelIneligible({
        machineId: 'mach-1',
        vendor: 'antigravity',
        accountId: 'acct-free',
        model: 'gemini-helium',
        now,
      }),
    ).toBe(false);

    const nextForProModel = resolveNextRunnerVendorAccount(
      vendorAccounts,
      'acct-pro-1',
      now,
      { vendor: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
      { machineId: 'mach-1', role: 'worker' },
    );
    expect(nextForProModel?.id).toBe('acct-pro-2');

    const nextForFreeModel = resolveNextRunnerVendorAccount(
      vendorAccounts,
      'acct-pro-1',
      now,
      { vendor: 'antigravity', model: 'gemini-helium' },
      { machineId: 'mach-1', role: 'worker' },
    );
    expect(nextForFreeModel?.id).toBe('acct-free');
  });

  test('spreads concurrent workers across distinct signed-in accounts when quota is unknown/null', () => {
    const now = Date.now();
    const vendorAccounts: MachineVendorAccounts = {
      activeAccountId: 'acct-pro-1',
      accounts: [acct('acct-pro-1'), acct('acct-pro-2'), acct('acct-pro-3'), acct('acct-pro-4')],
    };
    const scope = { vendor: 'antigravity', model: 'gemini-pro-orchestrator-neon' } as const;
    const inFlight = new Map<string, number>();
    const picked: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const choice = chooseRunnerVendorAccount(vendorAccounts, {
        now,
        scope,
        role: 'worker',
        machineId: 'mach-1',
        inFlightByAccountId: inFlight,
      });
      const id = choice?.id ?? 'none';
      picked.push(id);
      inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
    }
    expect(new Set(picked).size).toBe(4);
    expect(picked[0]).toBe('acct-pro-1');
  });

  test('respects inFlightByAccountId when spreading workers with unknown quota', () => {
    const now = Date.now();
    const vendorAccounts: MachineVendorAccounts = {
      activeAccountId: 'acct-pro-1',
      accounts: [acct('acct-pro-1'), acct('acct-pro-2'), acct('acct-pro-3')],
    };
    const choice = chooseRunnerVendorAccount(vendorAccounts, {
      now,
      scope: { vendor: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
      role: 'worker',
      machineId: 'mach-1',
      inFlightByAccountId: new Map([['acct-pro-1', 2]]),
    });
    expect(choice?.id).not.toBe('acct-pro-1');
  });
});

import { and, eq } from 'drizzle-orm';
import { providerCredentialState, session as sessionTable } from '../src/db/schema.js';
import { recordWorkerFailure } from '../src/routes/oar-streams/provider-failure.js';
import { switchOarSessionAccount } from '../src/services/machines/machine-accounts.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { bootServer, insertMachine } from './helpers.js';

describe('issue #7779: server integration for provider state isolation and manual switch quotaWait clearing', () => {
  const disposables: Array<() => void> = [];
  afterEach(() => {
    clearAccountModelIneligibility();
    for (const dispose of disposables.splice(0)) dispose();
  });

  test('model-confirmation mismatch does not poison team provider_credential_state when another Pro account exists', () => {
    const s = bootServer();
    disposables.push(s.dispose);
    const machId = insertMachine(s, {
      name: 'mac-mini-a',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          antigravity: {
            activeAccountId: 'acct-free',
            accounts: [acct('acct-free'), acct('acct-pro-2')],
          },
        },
      },
    });
    const now = Date.now();
    const sessionId = 'sess-7779-mismatch';
    s.ctx.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        machineId: machId,
        kind: 'worker',
        runtime: 'antigravity',
        status: 'failed',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-free',
    });

    const row = s.ctx.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row).toBeDefined();
    recordWorkerFailure(s.ctx, row!, {
      failure: 'model_confirmation_failed',
      credential: null,
      status: null,
      reason: 'could not confirm model gemini-pro-orchestrator-neon (native model=gemini-helium)',
      resetsAt: null,
      rateLimitType: null,
      appealUrl: null,
      verificationUrl: null,
    });

    const teamState = s.ctx.db
      .select()
      .from(providerCredentialState)
      .where(
        and(
          eq(providerCredentialState.provider, 'antigravity'),
          eq(providerCredentialState.credentialFingerprint, `${s.team.id}:antigravity`),
        ),
      )
      .get();
    expect(teamState).toBeUndefined();
    expect(
      isAccountModelIneligible({
        machineId: machId,
        vendor: 'antigravity',
        accountId: 'acct-free',
        model: 'gemini-pro-orchestrator-neon',
      }),
    ).toBe(true);
  });

  test('manual account switch on a quotaWait-parked active worker clears quotaWait, binds new account, and resumes', async () => {
    const s = bootServer();
    disposables.push(s.dispose);
    const machId = insertMachine(s, {
      name: 'mac-mini-b',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          antigravity: {
            activeAccountId: 'acct-pro-1',
            accounts: [acct('acct-pro-1'), acct('acct-pro-2')],
          },
        },
      },
    });
    const sent: unknown[] = [];
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machId, (ev) => sent.push(ev)));
    const now = Date.now();
    const sessionId = 'sess-7779-qw';
    s.ctx.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        machineId: machId,
        kind: 'worker',
        runtime: 'antigravity',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-pro-1',
      prompt: 'Resume task',
    });

    applyOarQuotaWait(
      {
        db: s.ctx.db,
        hub: s.ctx.hub,
        store: oarStreamStoreOf(s.ctx),
        user: s.ctx.user,
      },
      {
        sessionId,
        teamId: s.team.id,
        resetsAt: now + 3 * 60 * 60_000,
        block: {
          kind: 'quota',
          providerId: 'antigravity',
          reason: '429 quota exhausted',
        },
      },
    );
    expect(quotaWaitForSession({ db: s.ctx.db }, sessionId)).not.toBeNull();

    const switched = await switchOarSessionAccount(s.ctx, {
      teamId: s.team.id,
      sessionId,
      accountId: 'acct-pro-2',
    });
    expect(switched.restarted).toBe(true);
    expect(quotaWaitForSession({ db: s.ctx.db }, sessionId)).toBeNull();
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.accountId).toBe('acct-pro-2');
    expect(sent.length).toBeGreaterThan(0);
  });
});
