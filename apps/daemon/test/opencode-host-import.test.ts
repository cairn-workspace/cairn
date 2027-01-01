import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOpenCodeLocalAuthStore } from '@cairn/oar-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { localCredentialPathsForVendor } from '../src/engine/oar/runner-accounts/local-fast-probe.js';
import { copyOpencodeHostAuthToAccount } from '../src/engine/oar/runner-accounts/opencode-host-import.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/engine/oar/runner-accounts.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('opencode host login import preserves signed-in state for Worker dispatch', () => {
  it('copies host auth.json into the isolated account store so subsequent probes stay signed-in', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-opencode-import-'));
    tempDirs.push(root);
    const hostXdgData = join(root, 'host-xdg-data');
    const hostOpencodeDir = join(hostXdgData, 'opencode');
    mkdirSync(hostOpencodeDir, { recursive: true });
    writeFileSync(
      join(hostOpencodeDir, 'auth.json'),
      JSON.stringify({
        opencode: {
          type: 'oauth',
          access: 'test-token',
          email: 'owner@example.com',
        },
      }),
      { mode: 0o600 },
    );

    const prevXdgData = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = hostXdgData;
    try {
      const home = join(root, 'cairn-home');
      const noInst: RunnerAccountRuntime = {
        installation: async () => ({ kind: 'not_found' }),
      };
      const runtimes = Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, noInst]),
      ) as Record<(typeof RUNNER_ACCOUNT_VENDORS)[number], RunnerAccountRuntime>;
      runtimes.opencode = {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: '/nonexistent/opencode-test-stub',
          version: '2.4.1',
        }),
      };

      const mgr = new RunnerAccountsManager({
        home,
        runtimes,
        probeOpencodeAuth: async (_inst, env) => {
          const account = readOpenCodeLocalAuthStore(env);
          return account !== undefined ? { kind: 'logged_in', account } : { kind: 'logged_out' };
        },
      });

      const importedId = await mgr.importHostLogin('opencode');
      expect(importedId).not.toBeNull();
      if (importedId === null) return;

      const isolatedAuthJson = join(
        home,
        'accounts',
        'opencode',
        importedId,
        'data',
        'opencode',
        'auth.json',
      );
      expect(existsSync(isolatedAuthJson)).toBe(true);

      const snapshot = await mgr.snapshot({ forceRefresh: true });
      const opencodeAccounts = snapshot.opencode?.accounts ?? [];
      expect(opencodeAccounts).toHaveLength(1);
      expect(opencodeAccounts[0]?.id).toBe(importedId);
      expect(opencodeAccounts[0]?.state).toBe('signed-in');
    } finally {
      if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdgData;
    }
  });

  it('uses opencode CLI export and import when available for v2 opencode.db stores', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-opencode-cli-import-'));
    tempDirs.push(root);
    const home = join(root, 'cairn-home');
    let importedEnvDataHome: string | undefined;
    let importedPayload: string | undefined;

    const ok = await copyOpencodeHostAuthToAccount({
      home,
      accountId: 'acct_test123',
      platform: 'linux',
      hostEnv: { XDG_DATA_HOME: join(root, 'host-data') },
      installedCommand: async () => '/usr/bin/opencode',
      exportAuth: async () => '[{"provider":"opencode","key":"secret"}]',
      importAuth: async (_cmd, env, payload) => {
        importedEnvDataHome = env.XDG_DATA_HOME;
        importedPayload = payload;
      },
    });

    expect(ok).toBe(true);
    expect(importedEnvDataHome).toBe(join(home, 'accounts', 'opencode', 'acct_test123', 'data'));
    expect(importedPayload).toBe('[{"provider":"opencode","key":"secret"}]');
  });

  it('includes opencode.db in localCredentialPathsForVendor for OpenCode v2 hosts', () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-opencode-cred-'));
    tempDirs.push(root);
    const ocDir = join(root, 'opencode');
    mkdirSync(ocDir, { recursive: true });
    const dbPath = join(ocDir, 'opencode.db');
    writeFileSync(dbPath, '');

    const paths = localCredentialPathsForVendor('opencode', { XDG_DATA_HOME: root });
    expect(paths).toContain(dbPath);
  });
});
