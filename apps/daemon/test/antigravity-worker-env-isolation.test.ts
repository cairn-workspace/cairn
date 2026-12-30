import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';
import type { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('antigravity worker env isolation (#7879)', () => {
  test('enforces AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 even when accounts manager is absent or returns null', async () => {
    const cairnHome = makeTempDir('cairn-agy-home-');
    const userHome = makeTempDir('cairn-agy-user-');

    const withoutAccounts = createRuntimeEnvResolver({
      home: cairnHome,
      userHome,
      fetchCredential: vi.fn(async () => ({ env: {} })),
    });
    const envWithoutAccounts = await withoutAccounts({
      sessionId: 'sess-agy-1',
      runEpoch: 1,
      runtime: 'antigravity',
      accountId: undefined,
    });
    expect(envWithoutAccounts.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');

    const nullAccounts = {
      resolveLaunchEnv: vi.fn(() => null),
    } as unknown as RunnerAccountsManager;
    const withNullAccounts = createRuntimeEnvResolver({
      home: cairnHome,
      userHome,
      accounts: nullAccounts,
      fetchCredential: vi.fn(async () => ({ env: {} })),
    });
    const envWithNull = await withNullAccounts({
      sessionId: 'sess-agy-2',
      runEpoch: 1,
      runtime: 'antigravity',
      accountId: 'missing-acct',
    });
    expect(envWithNull.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });

  test('merges isolated account launch env when managed antigravity account resolves', async () => {
    const cairnHome = makeTempDir('cairn-agy-home-');
    const userHome = makeTempDir('cairn-agy-user-');
    const fakeStore = join(cairnHome, 'accounts', 'antigravity', 'acct-1', '.gemini');
    const accounts = {
      resolveLaunchEnv: vi.fn(() => ({
        accountId: 'acct-1',
        env: {
          GEMINI_HOME: fakeStore,
          HOME: join(cairnHome, 'accounts', 'antigravity', 'acct-1'),
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        },
      })),
    } as unknown as RunnerAccountsManager;

    const resolver = createRuntimeEnvResolver({
      home: cairnHome,
      userHome,
      accounts,
      fetchCredential: vi.fn(async () => ({ env: {} })),
    });
    const env = await resolver({
      sessionId: 'sess-agy-3',
      runEpoch: 1,
      runtime: 'antigravity',
      accountId: 'acct-1',
    });
    expect(env.GEMINI_HOME).toBe(fakeStore);
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });
});
