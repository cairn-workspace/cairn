import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  accountDirFor,
  accountEnvFor,
  accountProbeEnvFor,
  createAntigravityOwnStore,
} from '../src/account-env.js';
import { resolveOarHarnessRuntime } from '../src/harness-registry.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-account-launch-'));
  dirs.push(dir);
  return dir;
}

async function spawnedAgyArgs(home: string, accountId: string): Promise<string[]> {
  const log = join(home, `${accountId}.argv`);
  const fakeAgy = join(home, 'fake-agy');
  writeFileSync(
    fakeAgy,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nprintf 'force=%s\\n' "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" >> '${log}'\nexit 1\n`,
  );
  chmodSync(fakeAgy, 0o755);
  const runtime = resolveOarHarnessRuntime('antigravity') as unknown as {
    session(installation: unknown, options: unknown): Promise<unknown>;
  };
  await runtime
    .session(
      { kind: 'available', via: 'executable', command: fakeAgy, version: '1.6.0' },
      { cwd: home, env: accountEnvFor(home, 'antigravity', accountId) },
    )
    .catch(() => undefined);
  return readFileSync(log, 'utf8').split('\n');
}

describe('the agy process of an Antigravity account reads that account credential store', () => {
  test('each account launches agy with its own --gemini-dir', async () => {
    const home = scratch();
    mkdirSync(join(accountDirFor(home, 'antigravity', 'acct-a'), '.gemini'), { recursive: true });
    mkdirSync(join(accountDirFor(home, 'antigravity', 'acct-b'), '.gemini'), { recursive: true });

    const argsA = await spawnedAgyArgs(home, 'acct-a');
    const argsB = await spawnedAgyArgs(home, 'acct-b');

    expect(argsA).toContain(join(home, 'accounts', 'antigravity', 'acct-a', '.gemini'));
    expect(argsB).toContain(join(home, 'accounts', 'antigravity', 'acct-b', '.gemini'));
    expect(argsB).toContain('force=1');
    expect(argsB).not.toContain(join(home, 'accounts', 'antigravity', 'acct-a', '.gemini'));
  });

  test('login/probe setup does not symlink host conversations, while session accountEnvFor links them (#7138)', () => {
    const hostHome = scratch();
    const hostConversations = join(hostHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(hostConversations, { recursive: true });
    writeFileSync(join(hostConversations, 'huge-history.pb'), 'payload');
    const runnerHome = join(hostHome, '.cairn');

    createAntigravityOwnStore(runnerHome, 'acct_fresh', { hostHome });
    const probeEnv = accountProbeEnvFor(runnerHome, 'antigravity', 'acct_fresh', { hostHome });
    const storeConversations = join(
      probeEnv.GEMINI_HOME as string,
      'antigravity-cli',
      'conversations',
    );
    expect(existsSync(storeConversations)).toBe(false);

    accountEnvFor(runnerHome, 'antigravity', 'acct_fresh', { hostHome });
    expect(lstatSync(storeConversations).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(storeConversations, 'huge-history.pb'), 'utf8')).toBe('payload');
  });
});
