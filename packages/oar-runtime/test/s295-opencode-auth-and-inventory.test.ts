import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AvailableInstallation } from '@botiverse/oar';
import { OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ManagedRuntimeLike,
  probeManagedRuntime,
  probeOpencodeProviderAuth,
} from '../src/index.js';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const stubInstall: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/opencode',
  version: '2.4.1',
};

function createOpenCodeDb(
  xdgDataHome: string,
  options: {
    credentials?: Array<{
      id: string;
      integration_id: string;
      label: string;
      value: unknown;
      active: number;
      time_updated?: number;
    }>;
    accounts?: Array<{
      id: string;
      email: string;
      url: string;
      token_expiry?: number | null;
      time_updated?: number;
    }>;
    activeAccountId?: string | null;
  },
): void {
  const dir = join(xdgDataHome, 'opencode');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`
    CREATE TABLE credential (
      id TEXT PRIMARY KEY,
      integration_id TEXT,
      label TEXT NOT NULL,
      value TEXT NOT NULL,
      connector_id TEXT,
      method_id TEXT,
      active INTEGER,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
    CREATE TABLE account (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      url TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      token_expiry INTEGER,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
    CREATE TABLE account_state (
      id INTEGER PRIMARY KEY,
      active_account_id TEXT,
      active_org_id TEXT
    );
  `);
  const insertCred = db.prepare(
    'INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const cred of options.credentials ?? []) {
    const ts = cred.time_updated ?? 1_796_000_000_000;
    insertCred.run(
      cred.id,
      cred.integration_id,
      cred.label,
      JSON.stringify(cred.value),
      cred.active,
      ts,
      ts,
    );
  }
  const insertAcct = db.prepare(
    'INSERT INTO account (id, email, url, access_token, refresh_token, token_expiry, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const acct of options.accounts ?? []) {
    const ts = acct.time_updated ?? 1_796_000_000_000;
    insertAcct.run(
      acct.id,
      acct.email,
      acct.url,
      'at_test',
      'rt_test',
      acct.token_expiry ?? null,
      ts,
      ts,
    );
  }
  if (options.activeAccountId !== undefined) {
    db.prepare('INSERT INTO account_state (id, active_account_id) VALUES (1, ?)').run(
      options.activeAccountId,
    );
  }
  db.close();
}
describe('s295 OpenCode real account identity and authState', () => {
  it('extracts nested metadata.email and plan from opencode.db instead of literal Default', async () => {
    const xdg = makeTempDir('s295-oc-db-');
    const expires = Date.now() + 86_400_000;
    createOpenCodeDb(xdg, {
      credentials: [
        {
          id: 'cred_1',
          integration_id: 'opencode',
          label: 'Default',
          active: 1,
          value: {
            type: 'oauth',
            methodID: 'device',
            refresh: 'rt_1',
            access: 'st_1',
            expires,
            metadata: {
              server: 'https://opencode.ai/console',
              accountID: 'acc_1',
              email: 'alice@example.com',
              orgID: 'wrk_1',
              orgName: 'Default',
            },
          },
        },
      ],
    });

    const result = await probeOpencodeProviderAuth(stubInstall, {
      env: { XDG_DATA_HOME: xdg },
    });

    expect(result.kind).toBe('logged_in');
    expect(result.account?.email).toBe('alice@example.com');
    expect(result.account?.displayName).toBe('alice@example.com');
    expect(result.account?.plan).toBe('OpenCode Console');
    expect(result.account?.expiresAt).toBe(new Date(expires).toISOString());
  });

  it('extracts email from opencode.db account and account_state tables when credential is absent', async () => {
    const xdg = makeTempDir('s295-oc-acct-');
    const expiry = Date.now() + 86_400_000;
    createOpenCodeDb(xdg, {
      accounts: [
        {
          id: 'acc_2',
          email: 'bob@example.com',
          url: 'https://opencode.ai/console',
          token_expiry: expiry,
        },
      ],
      activeAccountId: 'acc_2',
    });

    const result = await probeOpencodeProviderAuth(stubInstall, {
      env: { XDG_DATA_HOME: xdg },
    });

    expect(result.kind).toBe('logged_in');
    expect(result.account?.email).toBe('bob@example.com');
    expect(result.account?.displayName).toBe('bob@example.com');
    expect(result.account?.plan).toBe('OpenCode Console');
  });

  it('extracts opencode-go provider and identity from auth.json fallback', async () => {
    const xdg = makeTempDir('s295-oc-json-');
    const dir = join(xdg, 'opencode');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'auth.json'),
      JSON.stringify({
        'opencode-go': {
          type: 'api',
          key: 'sk-go-test',
          email: 'go-user@example.com',
        },
      }),
    );

    const result = await probeOpencodeProviderAuth(stubInstall, {
      env: { XDG_DATA_HOME: xdg },
    });

    expect(result.kind).toBe('logged_in');
    expect(result.account?.email).toBe('go-user@example.com');
    expect(result.account?.displayName).toBe('go-user@example.com');
    expect(result.account?.plan).toBe('OpenCode Go');
  });

  it('reports logged_in and real accountLabel in probeManagedRuntime for opencode even when runtime.authStatus is absent', async () => {
    const xdg = makeTempDir('s295-oc-inv-');
    createOpenCodeDb(xdg, {
      credentials: [
        {
          id: 'cred_3',
          integration_id: 'opencode',
          label: 'Default',
          active: 1,
          value: {
            type: 'oauth',
            expires: Date.now() + 86_400_000,
            metadata: {
              server: 'https://opencode.ai/console',
              email: 'runner-oc@example.com',
              orgName: 'Default',
            },
          },
        },
      ],
    });

    const opencodeWithoutAuthStatus: ManagedRuntimeLike = {
      id: 'opencode',
      async installation() {
        return stubInstall;
      },
    };

    const loggedInEntry = await probeManagedRuntime('opencode', {
      runtimes: { opencode: opencodeWithoutAuthStatus },
      envForRuntime: () => ({ XDG_DATA_HOME: xdg }),
      forceRefresh: true,
    });

    expect(loggedInEntry.installState).toBe('available');
    expect(loggedInEntry.authState).toBe('logged_in');
    expect(loggedInEntry.accountLabel).toBe('runner-oc@example.com');

    const emptyXdg = makeTempDir('s295-oc-empty-');
    const loggedOutEntry = await probeManagedRuntime('opencode', {
      runtimes: { opencode: opencodeWithoutAuthStatus },
      envForRuntime: () => ({ XDG_DATA_HOME: emptyXdg }),
      forceRefresh: true,
    });

    expect(loggedOutEntry.authState).toBe(
      existsSync('/usr/local/bin/opencode') ? 'logged_out' : 'unknown',
    );
    expect(loggedOutEntry.accountLabel).toBeUndefined();
  });

  it.each(OAR_MANAGED_HARNESSES.map((h) => [h.id as OarManagedHarnessRuntime]))(
    'probes %s cleanly without throwing across all 24 harnesses',
    async (harnessId) => {
      const xdg = makeTempDir(`s295-matrix-${harnessId}-`);
      if (harnessId === 'opencode') {
        createOpenCodeDb(xdg, {
          credentials: [
            {
              id: 'cred_m',
              integration_id: 'opencode',
              label: 'Default',
              active: 1,
              value: {
                type: 'oauth',
                expires: Date.now() + 86_400_000,
                metadata: { email: 'matrix@example.com', orgName: 'Default' },
              },
            },
          ],
        });
      }
      const rt: ManagedRuntimeLike = {
        id: harnessId,
        async installation() {
          return {
            kind: 'available',
            via: 'executable',
            command: `/usr/local/bin/${harnessId}`,
            version: '1.0.0',
          };
        },
        ...(harnessId === 'opencode'
          ? {}
          : {
              authStatus: (async () => ({
                kind: 'logged_in',
                source: 'oauth',
                account: { email: `${harnessId}@example.com` },
              })) as NonNullable<ManagedRuntimeLike['authStatus']>,
            }),
      };

      const entry = await probeManagedRuntime(harnessId, {
        runtimes: { [harnessId]: rt },
        envForRuntime: () => ({ XDG_DATA_HOME: xdg }),
        forceRefresh: true,
      });

      expect(entry.installState).toBe('available');
      expect(entry.authState).toBe('logged_in');
      expect(entry.accountLabel).toBe(
        harnessId === 'opencode' ? 'matrix@example.com' : `${harnessId}@example.com`,
      );
    },
  );

  it('returns unknown instead of logged_out when opencode facade throws without local credentials', async () => {
    const xdg = makeTempDir('s295-oc-err-');
    const result = await probeOpencodeProviderAuth(stubInstall, {
      env: { XDG_DATA_HOME: xdg },
      createFacade: async () => {
        throw new Error('spawn timeout');
      },
    });
    expect(result.kind).toBe('unknown');
  });

  it('returns logged_out when opencode facade succeeds with no configured providers and no local credentials', async () => {
    const xdg = makeTempDir('s295-oc-none-');
    const result = await probeOpencodeProviderAuth(stubInstall, {
      env: { XDG_DATA_HOME: xdg },
      createFacade: async () => ({
        listProviders: async () => [],
        loginProviders: () => [],
        status: async () => ({ providerId: 'anthropic', configured: false }),
        login: async () => ({ providerId: 'anthropic', configured: false }),
        setApiKey: async () => {},
        logout: async () => {},
        close: async () => {},
      }),
    });
    expect(result).toEqual({ kind: 'logged_out' });
  });
});
