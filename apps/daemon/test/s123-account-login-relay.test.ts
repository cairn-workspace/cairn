import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, LoginResult, ProviderLoginInteraction } from '@botiverse/oar';
import { accountDirFor } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-s123-test-'));
  tempDirs.push(dir);
  return dir;
}

describe('s123 RunnerAccountsManager login relay', () => {
  test('drives openBrowser:false OAR login through starting -> open-url -> enter-code -> completed and registers account only on success', async () => {
    const home = makeTempHome();
    let capturedOpenBrowser: boolean | undefined;
    let capturedConfigDir: string | undefined;
    let capturedCode: string | undefined;

    const fakeClaudeRuntime = {
      installation: async (): Promise<AvailableInstallation> => ({
        kind: 'available',
        via: 'executable',
        command: 'claude',
        version: '2.0.0',
      }),
      login: async (
        _inst: AvailableInstallation,
        interaction: ProviderLoginInteraction,
        opts?: { env?: Record<string, string | null | undefined>; openBrowser?: boolean },
      ): Promise<LoginResult> => {
        capturedOpenBrowser = opts?.openBrowser;
        capturedConfigDir = opts?.env?.CLAUDE_CONFIG_DIR ?? undefined;
        expect(mgr.listVendorAccounts('claude').map((a) => a.id)).toEqual([]);
        interaction.onEvent({
          kind: 'auth_url',
          url: 'https://example.test/authorize?state=test',
        });
        capturedCode = await interaction.prompt({
          kind: 'manual_code',
          message: 'Paste code',
        });
        return {
          kind: 'logged_in',
          account: { email: 'work@example.com', plan: 'Max' },
        };
      },
    };

    const mgr = new RunnerAccountsManager({
      home,
      runtimes: { claude: fakeClaudeRuntime as never },
    });

    const events: Array<Record<string, unknown>> = [];
    await mgr.startLogin({
      loginId: 'login_1',
      vendor: 'claude',
      label: 'Work',
      onEvent: (ev) => {
        events.push(ev as unknown as Record<string, unknown>);
        if (ev.state === 'enter-code') {
          mgr.submitLoginCode('login_1', 'CODE-FROM-BROWSER');
        }
      },
    });

    expect(capturedOpenBrowser).toBe(false);
    expect(capturedConfigDir).toBeDefined();
    expect(existsSync(capturedConfigDir!)).toBe(true);
    expect(capturedCode).toBe('CODE-FROM-BROWSER');
    expect(events.map((e) => e.state)).toEqual(['starting', 'open-url', 'enter-code', 'completed']);
    const completedEv = events[events.length - 1]!;
    const newAccountId = completedEv.accountId as string;
    expect(typeof newAccountId).toBe('string');
    expect(
      mgr.listVendorAccounts('claude').some((a) => a.id === newAccountId && a.label === 'Work'),
    ).toBe(true);
    expect(capturedConfigDir).toBe(accountDirFor(home, 'claude', newAccountId));
  });

  test('cancel aborts OAR login and deletes the fresh account directory without registering', async () => {
    const home = makeTempHome();
    let freshDir: string | undefined;

    const fakeCodexRuntime = {
      installation: async (): Promise<AvailableInstallation> => ({
        kind: 'available',
        via: 'executable',
        command: 'codex',
        version: '1.0.0',
      }),
      login: async (
        _inst: AvailableInstallation,
        interaction: ProviderLoginInteraction,
        opts?: { env?: Record<string, string | null | undefined>; openBrowser?: boolean },
      ): Promise<LoginResult> => {
        freshDir = opts?.env?.CODEX_HOME ?? undefined;
        interaction.onEvent({
          kind: 'device_code',
          verificationUri: 'https://example.test/device',
          userCode: 'WXYZ-9999',
        });
        try {
          await interaction.prompt({ kind: 'manual_code', message: 'Enter code' });
        } catch {
          return { kind: 'cancelled' };
        }
        return { kind: 'logged_in' };
      },
    };

    const mgr = new RunnerAccountsManager({
      home,
      runtimes: { codex: fakeCodexRuntime as never },
    });

    const events: Array<Record<string, unknown>> = [];
    await mgr.startLogin({
      loginId: 'login_cancel',
      vendor: 'codex',
      onEvent: (ev) => {
        events.push(ev as unknown as Record<string, unknown>);
        if (ev.state === 'enter-code') {
          mgr.cancelLogin('login_cancel');
        }
      },
    });

    expect(events.map((e) => e.state)).toEqual(['starting', 'open-url', 'enter-code', 'cancelled']);
    expect(freshDir).toBeDefined();
    expect(existsSync(freshDir!)).toBe(false);
    expect(mgr.listVendorAccounts('codex').map((a) => a.id)).toEqual([]);
    const codexRoot = join(home, 'accounts', 'codex');
    if (existsSync(codexRoot)) {
      expect(readdirSync(codexRoot).filter((entry) => entry !== '_shared')).toEqual([]);
    }
  });
});
