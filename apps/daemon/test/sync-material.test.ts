import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { accountDirFor, accountProbeEnvFor } from '@cairn/oar-runtime';
import type { MachineAccountEntry } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type AccountSyncBundle,
  AccountSyncError,
  CLAUDE_SHARE_TOKEN_FILE,
  CLAUDE_SYNC_TOKEN_FILE,
} from '../src/engine/oar/account-sync-material.js';
import { devinCredentialsPathForEnv } from '../src/engine/oar/runner-accounts/probe.js';
import {
  type AccountSyncContext,
  exportAccountForSync,
  importAccountFromSync,
  keepClaudeShareTokenForAccount,
  syncedTokenEnvForAccount,
} from '../src/engine/oar/runner-accounts/sync-material.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountVendor,
  type StoredVendorState,
} from '../src/engine/oar/runner-accounts/types.js';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-sync-material-'));
  temps.push(dir);
  return dir;
}

function fakeClaudeToken(suffix: string): string {
  return ['sk', 'ant', 'oat01', `${suffix}0123456789abcdefghij`].join('-');
}

function makeVendors(): Record<RunnerAccountVendor, StoredVendorState> {
  const out = {} as Record<RunnerAccountVendor, StoredVendorState>;
  for (const vendor of RUNNER_ACCOUNT_VENDORS) {
    out[vendor] = { activeAccountId: null, order: [], accounts: {} };
  }
  return out;
}

function makeEntry(
  vendor: RunnerAccountVendor,
  id: string,
  label: string,
  state: MachineAccountEntry['state'],
): MachineAccountEntry {
  return {
    id,
    vendor,
    label,
    state,
    active: state !== 'signed-out',
    paused: false,
  } as MachineAccountEntry;
}

function makeContext(home: string) {
  const saveState = vi.fn();
  const resetAccountProbeCache = vi.fn();
  const probeAccount = vi.fn(
    async (vendor: RunnerAccountVendor, meta: { id: string; label: string }) =>
      makeEntry(vendor, meta.id, meta.label, 'signed-in'),
  );
  const notifyChange = vi.fn();
  const installedCommand = vi.fn(async () => null);
  const ctx: AccountSyncContext = {
    home,
    vendors: makeVendors(),
    accountEnvOptions: () => undefined,
    accountProbeEnv: (vendor, accountId) => accountProbeEnvFor(home, vendor, accountId),
    vendorEnvFor: () => ({}),
    installedCommand,
    saveState,
    resetAccountProbeCache,
    probeAccount,
    notifyChange,
  };
  return { ctx, saveState, resetAccountProbeCache, probeAccount, notifyChange, installedCommand };
}

describe('runner-accounts sync-material', () => {
  test('syncedTokenEnvForAccount returns oauth token only for claude with valid token', () => {
    const home = tempHome();
    const token = fakeClaudeToken('sync');
    const dir = accountDirFor(home, 'claude', 'acct-1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, CLAUDE_SYNC_TOKEN_FILE), `${token}\n`, 'utf8');

    expect(syncedTokenEnvForAccount(home, 'devin', 'acct-1')).toEqual({});
    expect(syncedTokenEnvForAccount(home, 'claude', 'missing')).toEqual({});
    expect(syncedTokenEnvForAccount(home, 'claude', 'acct-1')).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: token,
    });

    writeFileSync(join(dir, CLAUDE_SYNC_TOKEN_FILE), 'not-a-valid-token\n', 'utf8');
    expect(syncedTokenEnvForAccount(home, 'claude', 'acct-1')).toEqual({});
  });

  test('keepClaudeShareTokenForAccount validates token and account then writes share token', () => {
    const home = tempHome();
    const { ctx } = makeContext(home);
    const token = fakeClaudeToken('share');

    expect(() => keepClaudeShareTokenForAccount(ctx, 'acct-1', token)).toThrowError(
      new AccountSyncError('source-signed-out'),
    );
    ctx.vendors.claude.accounts['acct-1'] = { id: 'acct-1', label: 'Primary', paused: false };
    expect(() => keepClaudeShareTokenForAccount(ctx, 'acct-1', 'bad-token')).toThrowError(
      new AccountSyncError('source-signed-out'),
    );

    keepClaudeShareTokenForAccount(ctx, 'acct-1', token);
    expect(
      readFileSync(
        join(accountDirFor(home, 'claude', 'acct-1'), CLAUDE_SHARE_TOKEN_FILE),
        'utf8',
      ).trim(),
    ).toBe(token);
  });

  test('exportAccountForSync handles claude, devin, opencode, identity, and error branches', async () => {
    const home = tempHome();
    const { ctx } = makeContext(home);
    const syncToken = fakeClaudeToken('syncfallback');
    const shareToken = fakeClaudeToken('sharepref');

    await expect(exportAccountForSync(ctx, 'codex', 'acct-1')).rejects.toThrowError(
      new AccountSyncError('check-failed'),
    );
    await expect(exportAccountForSync(ctx, 'claude', 'missing')).rejects.toThrowError(
      new AccountSyncError('source-signed-out'),
    );

    ctx.vendors.claude.accounts['acct-1'] = {
      id: 'acct-1',
      label: 'Claude Work',
      paused: false,
      lastIdentity: 'alice@example.com',
    };
    ctx.vendors.claude.accounts['acct-2'] = { id: 'acct-2', label: 'No Identity', paused: false };
    await expect(exportAccountForSync(ctx, 'claude', 'acct-1')).rejects.toThrowError(
      new AccountSyncError('source-signed-out'),
    );

    const dir1 = accountDirFor(home, 'claude', 'acct-1');
    mkdirSync(dir1, { recursive: true });
    writeFileSync(join(dir1, CLAUDE_SYNC_TOKEN_FILE), `${syncToken}\n`, 'utf8');
    expect(await exportAccountForSync(ctx, 'claude', 'acct-1')).toEqual({
      v: 1,
      label: 'Claude Work',
      identity: 'alice@example.com',
      material: { kind: 'claude-token', token: syncToken },
    });

    writeFileSync(join(dir1, CLAUDE_SHARE_TOKEN_FILE), `${shareToken}\n`, 'utf8');
    expect((await exportAccountForSync(ctx, 'claude', 'acct-1')).material).toEqual({
      kind: 'claude-token',
      token: shareToken,
    });

    const dir2 = accountDirFor(home, 'claude', 'acct-2');
    mkdirSync(dir2, { recursive: true });
    writeFileSync(join(dir2, CLAUDE_SYNC_TOKEN_FILE), `${syncToken}\n`, 'utf8');
    expect('identity' in (await exportAccountForSync(ctx, 'claude', 'acct-2'))).toBe(false);

    ctx.vendors.devin.accounts['devin-1'] = { id: 'devin-1', label: 'Devin', paused: false };
    await expect(exportAccountForSync(ctx, 'devin', 'devin-1')).rejects.toThrowError(
      new AccountSyncError('source-signed-out'),
    );
    const credPath = devinCredentialsPathForEnv(ctx.accountProbeEnv('devin', 'devin-1'));
    mkdirSync(dirname(credPath), { recursive: true });
    writeFileSync(credPath, 'windsurf_api_key = ""\n', 'utf8');
    await expect(exportAccountForSync(ctx, 'devin', 'devin-1')).rejects.toThrowError(
      new AccountSyncError('source-signed-out'),
    );
    const validToml = 'windsurf_api_key = "aaa"\n';
    writeFileSync(credPath, validToml, 'utf8');
    expect(await exportAccountForSync(ctx, 'devin', 'devin-1')).toEqual({
      v: 1,
      label: 'Devin',
      material: { kind: 'devin-credentials', toml: validToml },
    });

    ctx.vendors.opencode.accounts['oc-1'] = { id: 'oc-1', label: 'OpenCode', paused: false };
    await expect(exportAccountForSync(ctx, 'opencode', 'oc-1')).rejects.toThrowError(
      new AccountSyncError('source-signed-out'),
    );
  });

  test('importAccountFromSync validates, imports claude/devin, updates existing, and rolls back on failure', async () => {
    const home = tempHome();
    const { ctx, saveState, resetAccountProbeCache, probeAccount, notifyChange } =
      makeContext(home);
    const token = fakeClaudeToken('import');
    const claudeBundle: AccountSyncBundle = {
      v: 1,
      label: 'Imported Claude',
      identity: 'bob@example.com',
      material: { kind: 'claude-token', token },
    };

    await expect(importAccountFromSync(ctx, 'codex', 'acct-1', claudeBundle)).rejects.toThrowError(
      new AccountSyncError('check-failed'),
    );
    await expect(importAccountFromSync(ctx, 'devin', 'acct-1', claudeBundle)).rejects.toThrowError(
      new AccountSyncError('check-failed'),
    );
    await expect(importAccountFromSync(ctx, 'claude', '../bad', claudeBundle)).rejects.toThrowError(
      new AccountSyncError('check-failed'),
    );
    ctx.vendors.claude.accounts['sys-1'] = {
      id: 'sys-1',
      label: 'Sys',
      paused: false,
      system: true,
    };
    await expect(importAccountFromSync(ctx, 'claude', 'sys-1', claudeBundle)).rejects.toThrowError(
      new AccountSyncError('check-failed'),
    );

    await importAccountFromSync(ctx, 'claude', 'acct-1', claudeBundle);
    expect(ctx.vendors.claude.activeAccountId).toBe('acct-1');
    expect(ctx.vendors.claude.order).toEqual(['acct-1']);
    expect(syncedTokenEnvForAccount(home, 'claude', 'acct-1')).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: token,
    });
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(notifyChange).toHaveBeenCalledWith({ kind: 'mutation', vendor: 'claude' });

    probeAccount.mockResolvedValueOnce(makeEntry('claude', 'acct-1', 'Imported Claude', 'limited'));
    await importAccountFromSync(ctx, 'claude', 'acct-1', claudeBundle);
    expect(resetAccountProbeCache).toHaveBeenCalledWith('claude', 'acct-1');

    const devinToml = 'windsurf_api_key = "bbb"\n';
    await importAccountFromSync(ctx, 'devin', 'devin-1', {
      v: 1,
      label: 'Imported Devin',
      material: { kind: 'devin-credentials', toml: devinToml },
    });
    expect(
      readFileSync(
        devinCredentialsPathForEnv(accountProbeEnvFor(home, 'devin', 'devin-1')),
        'utf8',
      ),
    ).toBe(devinToml);

    await expect(
      importAccountFromSync(ctx, 'opencode', 'oc-1', {
        v: 1,
        label: 'OpenCode',
        material: { kind: 'opencode-auth', export: '{}' },
      }),
    ).rejects.toThrowError(new AccountSyncError('check-failed'));

    probeAccount.mockResolvedValueOnce(makeEntry('claude', 'acct-bad', 'Bad', 'signed-out'));
    await expect(
      importAccountFromSync(ctx, 'claude', 'acct-bad', {
        v: 1,
        label: 'Bad',
        material: { kind: 'claude-token', token: fakeClaudeToken('bad') },
      }),
    ).rejects.toThrowError(new AccountSyncError('check-failed'));
    expect(ctx.vendors.claude.accounts['acct-bad']).toBeUndefined();
    expect(existsSync(accountDirFor(home, 'claude', 'acct-bad'))).toBe(false);
  });
});
