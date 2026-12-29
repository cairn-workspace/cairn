import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountDirFor, readDoubaoWebSession, writeDoubaoWebSession } from '@cairn/oar-runtime';
import type { MachineAccountLoginEventBody } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type LoginFlowContext,
  startRunnerLogin,
} from '../src/runtime/oar/runner-accounts/login.js';
import {
  type ActiveLoginEntry,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from '../src/runtime/oar/runner-accounts/types.js';

const dirs: string[] = [];
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function emptyVendors(): Record<RunnerAccountVendor, StoredVendorState> {
  return Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [v, { activeAccountId: null, order: [], accounts: {} }]),
  ) as unknown as Record<RunnerAccountVendor, StoredVendorState>;
}

function makeCtx(
  home: string,
  vendors: Record<RunnerAccountVendor, StoredVendorState>,
  extra: Partial<LoginFlowContext> = {},
): LoginFlowContext {
  const activeLogins = extra.activeLogins ?? new Map<string, ActiveLoginEntry>();
  const stub: RunnerAccountRuntime = {
    installation: async () => ({
      kind: 'available',
      id: 'stub',
      command: 'stub',
      via: 'executable',
    }),
  };
  return {
    home,
    platform: process.platform,
    probeTimeoutMs: 5_000,
    runtimes: Object.fromEntries(RUNNER_ACCOUNT_VENDORS.map((v) => [v, stub])) as Record<
      RunnerAccountVendor,
      RunnerAccountRuntime
    >,
    vendors,
    activeLogins,
    pendingSignOuts: new Map(),
    accountEnvOptions: () => undefined,
    accountCliEnv: (v, id): Record<string, string> =>
      v === 'doubao'
        ? { DOUBAO_WEB_SESSION_FILE: join(accountDirFor(home, 'doubao', id), 'web-session.json') }
        : {},
    ensureAccount: (v, id, label) => {
      const m: StoredAccountMeta = { id, label: label ?? id, paused: false };
      vendors[v].accounts[id] = m;
      if (!vendors[v].order.includes(id))
        vendors[v] = { ...vendors[v], order: [...vendors[v].order, id] };
      return m;
    },
    listVendorAccounts: (v) => Object.values(vendors[v].accounts),
    deleteAccount: async () => true,
    clearSuspension: () => {},
    resetAccountProbeCache: () => {},
    adoptAccountAsSystemLogin: () => {},
    probeAccount: async () => {
      throw new Error('unexpected');
    },
    probeHostLogin: async () => ({ loggedIn: false }),
    importHostLogin: async () => null,
    cancelLogin: (id) => {
      const e = activeLogins.get(id);
      if (!e) return false;
      e.controller.abort();
      return true;
    },
    saveState: () => {},
    notifyChange: () => {},
    signedInTwinOf: async () => null,
    ...extra,
  };
}

describe('doubao web_quota login flow', () => {
  test('bridges QR scan, isolates path, persists before completed, notifies sign-in', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-db-web-'));
    dirs.push(home);
    const vendors = emptyVendors();
    vendors.doubao.accounts.acct_db1 = {
      id: 'acct_db1',
      label: 'DB1',
      paused: false,
    };
    vendors.doubao = { ...vendors.doubao, order: [...vendors.doubao.order, 'acct_db1'] };
    const signedIn: Array<{ vendor: RunnerAccountVendor; accountId: string }> = [];
    const cliLoginSpy = vi.fn();
    let existedAtCompleted = false;
    const expectedPath = join(accountDirFor(home, 'doubao', 'acct_db1'), 'web-session.json');

    const ctx = makeCtx(home, vendors, {
      runtimes: {
        ...makeCtx(home, vendors).runtimes,
        doubao: { login: cliLoginSpy },
      },
      onAccountSignedIn: (vendor, accountId) => signedIn.push({ vendor, accountId }),
      startDoubaoWebQrLogin: async (options) => {
        options?.onScan?.(PNG);
        const target = options?.sessionPath ?? expectedPath;
        writeDoubaoWebSession(
          { cookie: 'sessionid=fresh', updatedAt: '2026-12-29T01:00:00Z' },
          target,
        );
        return { kind: 'logged_in', sessionPath: target };
      },
    });
    const events: MachineAccountLoginEventBody[] = [];
    await startRunnerLogin(ctx, {
      loginId: 'l1',
      vendor: 'doubao',
      accountId: 'acct_db1',
      mode: 'web_quota',
      onEvent: (ev) => {
        if (ev.state === 'completed') existedAtCompleted = existsSync(expectedPath);
        events.push(ev);
      },
    });
    expect(cliLoginSpy).not.toHaveBeenCalled();
    expect(events.map((e) => e.state)).toEqual(['starting', 'scan', 'completed']);
    expect(events[1]?.qr).toBe(PNG);
    expect(existedAtCompleted).toBe(true);
    expect(signedIn).toEqual([{ vendor: 'doubao', accountId: 'acct_db1' }]);
    expect(readDoubaoWebSession(expectedPath)?.cookie).toBe('sessionid=fresh');
  });

  test('failure preserves existing valid web-session.json', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-db-fail-'));
    dirs.push(home);
    const vendors = emptyVendors();
    vendors.doubao.accounts.acct_db1 = {
      id: 'acct_db1',
      label: 'DB1',
      paused: false,
    };
    vendors.doubao = { ...vendors.doubao, order: [...vendors.doubao.order, 'acct_db1'] };
    const sessionPath = join(accountDirFor(home, 'doubao', 'acct_db1'), 'web-session.json');
    writeDoubaoWebSession(
      { cookie: 'sessionid=keep', updatedAt: '2026-12-29T00:00:00Z' },
      sessionPath,
    );

    const ctx = makeCtx(home, vendors, {
      startDoubaoWebQrLogin: async () => ({ kind: 'failed', reason: 'expired', detail: 'expired' }),
    });
    const events: MachineAccountLoginEventBody[] = [];
    await startRunnerLogin(ctx, {
      loginId: 'l2',
      vendor: 'doubao',
      accountId: 'acct_db1',
      mode: 'web_quota',
      onEvent: (ev) => {
        events.push(ev);
      },
    });
    expect(events.map((e) => e.state)).toEqual(['starting', 'failed']);
    expect(readFileSync(sessionPath, 'utf8')).toContain('sessionid=keep');
  });
});
