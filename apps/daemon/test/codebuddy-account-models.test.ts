import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codebuddyRuntime } from '@botiverse/oar';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-codebuddy-models-'));
  tempDirs.push(dir);
  return dir;
}

function writeFakeCli(path: string, account: Record<string, string> | null): void {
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
}

describe.skipIf(process.platform === 'win32')('CodeBuddy account reported models', () => {
  function managerFor(command: string, listModels: RunnerAccountRuntime['listModels']) {
    const idle = {
      installation: async () => ({ kind: 'not_found' as const, checked: [] }),
      sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
      refusedSessionOptions: {},
      manualCompaction: { kind: 'unsupported', reason: 'not supported' },
      listModels: async () => ({ kind: 'unsupported' as const, reason: 'idle' }),
      authStatus: async () => ({ kind: 'logged_out' as const, source: 'cli' as const }),
    } as unknown as RunnerAccountRuntime;
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: {
        codebuddy: {
          ...idle,
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command,
            version: '2.192.0',
          }),
          authStatus: codebuddyRuntime.authStatus,
          listModels,
        } as unknown as RunnerAccountRuntime,
        claude: idle,
        codex: idle,
        devin: idle,
        opencode: idle,
        antigravity: idle,
      },
    });
    mgr.ensureAccount('codebuddy', 'acct_cb', 'CodeBuddy');
    return mgr;
  }

  test('a signed-in CodeBuddy account publishes listModels output on accounts[].models and retains it across skipped model probes', async () => {
    const dir = tempDir();
    const cli = join(dir, 'codebuddy');
    writeFakeCli(cli, {
      uid: 'f3b1c2d4-0000-4000-8000-000000000001',
      nickname: 'cb-models-owner',
      type: 'personal',
      userId: 'f3b1c2d4-0000-4000-8000-000000000001',
      userName: 'cb-models-owner',
      userNickname: 'cb-models-owner',
      token: 'cb-token-must-not-leak',
    });

    let listPhase: 'models' | 'skip' = 'models';
    const listModels = vi.fn(async () => {
      if (listPhase === 'skip') return { kind: 'unsupported' as const, reason: 'deferred' };
      return {
        kind: 'ok' as const,
        models: [
          { id: 'hy4flash-free', displayName: 'Hy4 Flash' },
          {
            id: 'hy4std',
            displayName: 'Hy4 Std',
            effortLevels: ['low', 'high'],
            defaultEffort: 'low',
          },
        ],
      };
    });

    const mgr = managerFor(cli, listModels);
    const snap1 = await mgr.snapshot();
    const acct1 = snap1.codebuddy?.accounts.find((entry) => entry.id === 'acct_cb');
    expect(acct1?.state).toBe('signed-in');
    expect(acct1?.models?.map((m) => m.id)).toEqual(['hy4flash-free', 'hy4std']);
    expect(acct1?.models?.[1]?.thinkingLevels).toEqual(['low', 'high']);
    expect(acct1?.models?.[0]?.free).toBe(true);
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(snap1)).not.toContain('cb-token-must-not-leak');

    listPhase = 'skip';
    const snap2 = await mgr.snapshot({ forceRefresh: true });
    const acct2 = snap2.codebuddy?.accounts.find((entry) => entry.id === 'acct_cb');
    expect(acct2?.state).toBe('signed-in');
    expect(acct2?.models?.map((m) => m.id)).toEqual(['hy4flash-free', 'hy4std']);
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  test('a signed-out CodeBuddy account publishes no account models even when listModels returns entries', async () => {
    const cli = join(tempDir(), 'codebuddy');
    writeFakeCli(cli, null);
    const listModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'hy4flash-free', displayName: 'Hy4 Flash' }],
    }));
    const mgr = managerFor(cli, listModels);

    const snap = await mgr.snapshot();
    const acct = snap.codebuddy?.accounts.find((entry) => entry.id === 'acct_cb');
    expect(acct?.state).toBe('signed-out');
    expect(acct?.models).toBeUndefined();
  });
});
