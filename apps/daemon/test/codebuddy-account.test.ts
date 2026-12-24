import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codebuddyRuntime } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-codebuddy-identity-'));
  tempDirs.push(dir);
  return dir;
}

const ACCESS_TOKEN = 'cb-access-token-must-stay-on-the-runner';

function fakeCodebuddyCli(dir: string, account: Record<string, string> | null): string {
  const path = join(dir, 'codebuddy');
  const script = `#!/usr/bin/env node
const account = ${JSON.stringify(account)};
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const frame = JSON.parse(line);
    if (frame.type !== 'control_request') continue;
    const response = { request_id: frame.request_id, subtype: 'success', response: { models: [], account } };
    process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n');
  }
});
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

function runtimeOver(command: string): RunnerAccountRuntime {
  const stub: SessionlessRuntime = {
    installation: async () => ({ kind: 'not_found' }),
    sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
    refusedSessionOptions: {},
    manualCompaction: { kind: 'unsupported', reason: 'not supported' },
    listModels: async () => ({ kind: 'ok', models: [{ id: 'hy3', name: 'Hy3' }] }),
    authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
  };
  return {
    ...stub,
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command,
      version: '2.190.0',
    }),
    authStatus: codebuddyRuntime.authStatus,
  };
}

function managerWith(codebuddy: RunnerAccountRuntime): RunnerAccountsManager {
  const idle = runtimeOver('/nonexistent/cli');
  return new RunnerAccountsManager({
    home: tempDir(),
    runtimes: {
      claude: { ...idle, installation: async () => ({ kind: 'not_found' }) },
      codex: { ...idle, installation: async () => ({ kind: 'not_found' }) },
      devin: { ...idle, installation: async () => ({ kind: 'not_found' }) },
      opencode: { ...idle, installation: async () => ({ kind: 'not_found' }) },
      antigravity: { ...idle, installation: async () => ({ kind: 'not_found' }) },
      codebuddy,
    },
  });
}

describe.skipIf(process.platform === 'win32')('CodeBuddy account identity', () => {
  test('a signed-in CodeBuddy account is named by its CodeBuddy nickname, and its token never leaves the runner', async () => {
    const cli = fakeCodebuddyCli(tempDir(), {
      uid: 'f3b1c2d4-0000-4000-8000-000000000001',
      nickname: 'cb-owner',
      type: 'personal',
      userId: 'f3b1c2d4-0000-4000-8000-000000000001',
      userName: 'cb-owner',
      userNickname: 'cb-owner',
      token: ACCESS_TOKEN,
    });
    const mgr = managerWith(runtimeOver(cli));
    mgr.ensureAccount('codebuddy', 'acct_cb', 'CodeBuddy');

    const snap = await mgr.snapshot();
    const account = snap.codebuddy?.accounts.find((entry) => entry.id === 'acct_cb');

    expect(account?.state).toBe('signed-in');
    expect(account?.identity).toBe('cb-owner');
    expect(JSON.stringify(snap)).not.toContain(ACCESS_TOKEN);
    expect(JSON.stringify(snap)).not.toContain('f3b1c2d4-0000-4000-8000-000000000001');
  });

  test('a signed-out CodeBuddy account carries no identity', async () => {
    const mgr = managerWith(runtimeOver(fakeCodebuddyCli(tempDir(), null)));
    mgr.ensureAccount('codebuddy', 'acct_cb', 'CodeBuddy');

    const account = (await mgr.snapshot()).codebuddy?.accounts.find(
      (entry) => entry.id === 'acct_cb',
    );

    expect(account?.state).toBe('signed-out');
    expect(account?.identity).toBeUndefined();
  });
});

function signedInRuntime(command: string, calls: { login: number }) {
  return {
    installation: async () => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command,
      version: '1.0.0',
    }),
    authStatus: async () => ({
      kind: 'logged_in' as const,
      source: 'cli',
      account: { displayName: 'owner' },
    }),
    listModels: async () => ({ kind: 'ok' as const, models: [{ id: 'm', name: 'm' }] }),
    login: async () => {
      calls.login += 1;
      return { kind: 'logged_in' as const };
    },
  };
}

describe('a runner holds one CodeBuddy account', () => {
  test('CodeBuddy keeps its sign-in in the OS user home whatever CODEBUDDY_CONFIG_DIR says, so a second sign-in on the runner is refused', async () => {
    const calls = { login: 0 };
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: { codebuddy: signedInRuntime('codebuddy', calls) as never },
    });
    mgr.ensureAccount('codebuddy', 'acct_cb', 'owner');
    const states: string[] = [];

    await mgr.startLogin({
      loginId: 'second',
      vendor: 'codebuddy',
      onEvent: (event) => {
        states.push(event.state);
      },
    });

    expect(calls.login).toBe(0);
    expect(states).toEqual(['failed']);
    expect((await mgr.snapshot()).codebuddy?.accounts.map((account) => account.id)).toEqual([
      'acct_cb',
    ]);
  });

  test('a vendor whose account directory holds its sign-in still adds a second account', async () => {
    const calls = { login: 0 };
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: { claude: signedInRuntime('claude', calls) as never },
    });
    mgr.ensureAccount('claude', 'acct_first', 'owner');

    await mgr.startLogin({ loginId: 'second', vendor: 'claude', onEvent: () => {} });

    expect(calls.login).toBe(1);
  });
});
