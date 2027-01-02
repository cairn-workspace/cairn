import type { AvailableInstallation, VersionUnsupportedInstallation } from '@botiverse/oar';
import { describe, expect, it } from 'vitest';
import {
  checkInstallationSuggestedVersion,
  createAgySessionlessOperations,
  type SessionlessRuntime,
  summarizeInstallation,
} from '../src/engine/sessionless.js';

const AVAILABLE_INSTALL: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  version: '1.2.3',
  command: '/Users/alice/.local/bin/agy',
  shadowed: ['/home/bob/bin/agy'],
};

const VERSION_UNSUPPORTED_INSTALL: VersionUnsupportedInstallation = {
  kind: 'unsupported',
  code: 'version_unsupported',
  via: 'executable',
  command: '/home/alice/bin/agy',
  reason: 'Binary at /home/alice/bin/agy for alice@example.com is too old',
  installedVersion: '0.1.0',
  requiredVersion: '1.0.0',
};

describe('oar-runtime sessionless operations', () => {
  it('summarizes installation snapshots and redacts paths and emails', () => {
    const avail = summarizeInstallation(AVAILABLE_INSTALL, 'antigravity');
    expect(avail).toMatchObject({
      kind: 'available',
      via: 'executable',
      version: '1.2.3',
      command: '[REDACTED_PATH]',
      shadowedCount: 1,
    });
    expect(summarizeInstallation({ kind: 'not_found' })).toEqual({ kind: 'not_found' });
    expect(checkInstallationSuggestedVersion('antigravity', { kind: 'not_found' })).toBeNull();

    const unsup = summarizeInstallation(VERSION_UNSUPPORTED_INSTALL);
    expect(unsup).toMatchObject({
      kind: 'unsupported',
      code: 'version_unsupported',
      installedVersion: '0.1.0',
      requiredVersion: '1.0.0',
    });
    expect(unsup.reason).toContain('[REDACTED_PATH]');
    expect(unsup.reason).toContain('[REDACTED_EMAIL]');
    expect(unsup.reason).not.toContain('alice@example.com');
  });

  it('returns unsupported for omitted facets and unavailable when probe throws', async () => {
    const emptyOps = createAgySessionlessOperations({} satisfies SessionlessRuntime);
    for (const [op, res] of [
      ['installation', await emptyOps.installation()],
      ['listModels', await emptyOps.listModels()],
      ['authStatus', await emptyOps.authStatus()],
      ['accountUsage', await emptyOps.accountUsage()],
      ['checkUpdate', await emptyOps.checkUpdate()],
      ['upgrade', await emptyOps.upgrade()],
    ] as const) {
      expect(res).toMatchObject({
        kind: 'unsupported',
        operation: op,
        code: 'capability_unavailable',
      });
    }

    const throwingOps = createAgySessionlessOperations({
      installation: async () => {
        throw new Error('Failed reading /Users/bob/.config for bob@example.com');
      },
    });
    const failed = await throwingOps.installation();
    expect(failed.kind).toBe('unavailable');
    if (failed.kind === 'unavailable') {
      expect(failed.code).toBe('probe_failed');
      expect(failed.reason).toContain('[REDACTED_PATH]');
      expect(failed.reason).toContain('[REDACTED_EMAIL]');
    }
  });

  it('redacts sensitive fields in listModels, authStatus, and accountUsage', async () => {
    const ops = createAgySessionlessOperations({
      id: 'antigravity',
      installation: async () => AVAILABLE_INSTALL,
      listModels: async () => ({
        kind: 'ok',
        models: [
          {
            id: 'agy-fast',
            displayName: 'Fast for alice@example.com',
            default: true,
            disabled: { reason: 'Missing key at /home/alice/.key' },
            effortLevels: ['low', 'high'],
            defaultEffort: 'high',
            serviceTiers: ['default'],
            provider: { id: 'p1', displayName: 'Provider /Users/alice' },
          },
        ],
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        source: '/Users/alice/.agy/auth.json',
        account: { email: 'alice@example.com', plan: 'Pro', method: 'oauth' },
      }),
      accountUsage: async () => ({
        kind: 'available',
        email: 'alice@example.com',
        plan: 'Pro',
        rateLimited: false,
        windows: [{ label: '5h', usedRatio: 0.4, scope: { kind: 'model', name: 'agy-fast' } }],
        credits: { available: true, balance: '100' },
        limitResets: {
          available: 1,
          resets: [{ id: 'r1', status: 'available', title: 'Reset for alice@example.com' }],
        },
      }),
    });

    const models = await ops.listModels();
    expect(models.kind).toBe('ok');
    if (models.kind === 'ok') {
      expect(models.value[0]?.displayName).toBe('Fast for [REDACTED_EMAIL]');
      expect(models.value[0]?.disabledReason).toBe('Missing key at [REDACTED_PATH]');
      expect(models.value[0]?.provider).toBe('Provider [REDACTED_PATH]');
    }

    const auth = await ops.authStatus();
    expect(auth.kind).toBe('ok');
    if (auth.kind === 'ok' && auth.value.kind === 'logged_in') {
      expect(auth.value.source).toBe('[REDACTED_PATH]');
      expect(auth.value.account?.email).toBe('[REDACTED_EMAIL]');
    }

    const usage = await ops.accountUsage();
    expect(usage.kind).toBe('ok');
    if (usage.kind === 'ok' && usage.value.kind === 'available') {
      expect(usage.value.email).toBe('[REDACTED_EMAIL]');
      expect(usage.value.limitResets?.resets?.[0]?.title).toBe('Reset for [REDACTED_EMAIL]');
    }
  });

  it('allows version_unsupported for checkUpdate and upgrade while rejecting not_found', async () => {
    const ops = createAgySessionlessOperations({
      installation: async () => VERSION_UNSUPPORTED_INSTALL,
      checkUpdate: async () => ({
        kind: 'ok',
        installed: '0.1.0',
        latest: '1.2.3',
        updateAvailable: true,
        source: '/Users/alice/registry',
      }),
      upgrade: async () => ({
        kind: 'upgraded',
        from: '0.1.0',
        to: '1.2.3',
        output: 'Installed to /home/alice/.local/bin/agy for alice@example.com',
      }),
    });

    expect(await ops.checkUpdate()).toEqual({
      kind: 'ok',
      value: {
        kind: 'ok',
        installed: '0.1.0',
        latest: '1.2.3',
        updateAvailable: true,
        source: '[REDACTED_PATH]',
      },
    });
    expect(await ops.upgrade()).toEqual({
      kind: 'ok',
      value: {
        kind: 'upgraded',
        from: '0.1.0',
        to: '1.2.3',
        output: 'Installed to [REDACTED_PATH] for [REDACTED_EMAIL]',
      },
    });

    const notFoundOps = createAgySessionlessOperations({
      installation: async () => ({ kind: 'not_found' }),
      checkUpdate: async () => ({
        kind: 'ok',
        installed: '0.1.0',
        latest: '1.2.3',
        updateAvailable: true,
        source: 'npm',
      }),
    });
    expect(await notFoundOps.checkUpdate()).toMatchObject({
      kind: 'unsupported',
      operation: 'checkUpdate',
      code: 'not_found',
    });
  });
});
