import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  accountDirFor,
  type Runtime,
  type SessionOptions,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { HelperCrewManager } from '../src/runtime/oar/helper-crew.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const dir = makeTempDir('cairn-helper-acct-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@cairn.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Cairn Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeCapturingRuntime(
  id: string,
  captured: Array<{ runtime: string; env: Readonly<Record<string, string | null>> | undefined }>,
): Runtime {
  return {
    id,
    async installation() {
      return { kind: 'available', via: 'executable', command: `/bin/fake-${id}`, version: '1.0' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      captured.push({ runtime: id, env: options.env });
      return {
        id: `sess-${id}-${captured.length}`,
        prompt: async () => ({ kind: 'accepted' as const }),
        deliver: async () => ({ landed: 'prompted' as const }),
        rawEvents: () => () => {},
        events: () => () => {},
        status: () => ({ value: { kind: 'idle' as const } }),
        waitForIdle: async () => {},
        interrupt: async () => ({ kind: 'accepted' as const }),
        close: async () => {},
        dispose: async () => {},
      } as never;
    },
  } as unknown as Runtime;
}

describe('L2-5: Helper inherits parent Worker account on same vendor when usable', () => {
  test('same-vendor Claude helper inherits parent Worker accountId instead of runner activeAccountId, strips host keys, and falls back on paused/limited/different vendor', async () => {
    const home = makeTempDir('cairn-helper-acct-home-');
    const repo = initTempGitRepo();
    const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });
    accounts.ensureAccount('claude', 'acct-a', 'Claude A');
    accounts.ensureAccount('claude', 'acct-b', 'Claude B');
    accounts.setActive('claude', 'acct-a');
    accounts.ensureAccount('codex', 'acct-codex-1', 'Codex 1');
    accounts.setActive('codex', 'acct-codex-1');
    accounts.ensureAccount('antigravity', 'acct-agy-pro', 'AGY Pro');
    accounts.ensureAccount('antigravity', 'acct-agy-ultra', 'AGY Ultra');
    accounts.setActive('antigravity', 'acct-agy-pro');

    const captured: Array<{
      runtime: string;
      env: Readonly<Record<string, string | null>> | undefined;
    }> = [];
    const runtimesMap = new Map<string, Runtime>([
      ['claude', makeCapturingRuntime('claude', captured)],
      ['codex', makeCapturingRuntime('codex', captured)],
      ['antigravity', makeCapturingRuntime('antigravity', captured)],
    ]);

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-claude-b',
      parentCwd: repo,
      parentRuntime: 'claude',
      parentAccountId: 'acct-b',
      accounts,
      subagentsOptions: {
        cwd: repo,
        runtimes: { get: (id: string) => runtimesMap.get(id) },
      },
    });

    // 1. Same vendor (claude) -> must inherit parent's acct-b, NOT active acct-a
    const sameVendor = await manager.callHelper({
      runtime: 'claude',
      name: 'claude-helper-1',
      task: 'Inspect repo',
      workspaceMode: 'shared',
    });
    expect(sameVendor.ok).toBe(true);
    expect(captured[0]?.env?.CLAUDE_CONFIG_DIR).toBe(accountDirFor(home, 'claude', 'acct-b'));
    expect(captured[0]?.env?.ANTHROPIC_API_KEY).toBe('');

    // 2. Different vendor (codex) -> must use codex's own account, NOT parent's claude acct-b
    const diffVendor = await manager.callHelper({
      runtime: 'codex',
      name: 'codex-helper-1',
      task: 'Inspect with codex',
      workspaceMode: 'shared',
    });
    expect(diffVendor.ok).toBe(true);
    expect(captured[1]?.env?.CODEX_HOME).toBe(accountDirFor(home, 'codex', 'acct-codex-1'));

    // 3. Parent's acct-b gets paused -> next same-vendor helper must fall back to healthy acct-a
    accounts.patchAccount('claude', 'acct-b', { paused: true });
    const pausedFallback = await manager.callHelper({
      runtime: 'claude',
      name: 'claude-helper-2',
      task: 'Inspect after parent paused',
      workspaceMode: 'shared',
    });
    expect(pausedFallback.ok).toBe(true);
    expect(captured[2]?.env?.CLAUDE_CONFIG_DIR).toBe(accountDirFor(home, 'claude', 'acct-a'));

    // 4. Parent's acct-b unpaused then quota-limited -> falls back to healthy acct-a
    accounts.patchAccount('claude', 'acct-b', {
      paused: false,
      limitedUntil: Date.now() + 3_600_000,
    });
    const limitedFallback = await manager.callHelper({
      runtime: 'claude',
      name: 'claude-helper-3',
      task: 'Inspect after parent limited',
      workspaceMode: 'shared',
    });
    expect(limitedFallback.ok).toBe(true);
    expect(captured[3]?.env?.CLAUDE_CONFIG_DIR).toBe(accountDirFor(home, 'claude', 'acct-a'));

    await manager.closeAll();

    // 5. Antigravity parent on acct-agy-ultra -> helper inherits acct-agy-ultra + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
    const agyManager = new HelperCrewManager({
      parentSessionId: 'worker-agy-ultra',
      parentCwd: repo,
      parentRuntime: 'antigravity',
      parentAccountId: 'acct-agy-ultra',
      accounts,
      subagentsOptions: {
        cwd: repo,
        runtimes: { get: (id: string) => runtimesMap.get(id) },
      },
    });
    const agyHelper = await agyManager.callHelper({
      runtime: 'antigravity',
      name: 'agy-helper-1',
      task: 'Inspect on AGY',
      workspaceMode: 'shared',
    });
    expect(agyHelper.ok).toBe(true);
    const agyEnv = captured[4]?.env;
    expect(agyEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(
      Object.values(agyEnv ?? {}).some(
        (v) =>
          typeof v === 'string' &&
          v.startsWith(accountDirFor(home, 'antigravity', 'acct-agy-ultra')),
      ),
    ).toBe(true);
    await agyManager.closeAll();
  });
});
