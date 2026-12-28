import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('progressive host account discovery', () => {
  test('publishes fast vendors to cachedSnapshot and fires onChange before slow vendors finish', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-progressive-probe-'));
    tempDirs.push(home);
    const unavailable: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };
    const fastCodebuddy: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/codebuddy',
        version: '2.1.0',
      }),
      authStatus: async () => ({ kind: 'logged_in', source: 'mock', account: { email: 'a@b.c' } }),
    };
    const slowCursor: RunnerAccountRuntime = {
      installation: async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return { kind: 'not_found' };
      },
    };

    const manager = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 5_000,
      usageProbeTimeoutMs: 10_000,
      runtimes: {
        claude: unavailable,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
        codebuddy: fastCodebuddy,
        cursor: slowCursor,
      },
    });

    let notifiedEarly = false;
    manager.watch(() => {
      if (manager.cachedSnapshot().codebuddy?.detected?.identity === 'a@b.c') {
        notifiedEarly = true;
      }
    });

    const fullPromise = manager.snapshot();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(notifiedEarly).toBe(true);
    expect(manager.cachedSnapshot().codebuddy?.detected?.identity).toBe('a@b.c');
    await fullPromise;
  });

  test('caps slow installation discovery probes to short budget', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-install-budget-'));
    tempDirs.push(home);
    const unavailable: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };
    const receivedInstallTimeouts: Array<number | undefined> = [];
    const slowInstall: RunnerAccountRuntime = {
      installation: async (opts) => {
        receivedInstallTimeouts.push(opts?.timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { kind: 'not_found' };
      },
    };

    const manager = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 25_000,
      usageProbeTimeoutMs: 45_000,
      runtimes: {
        claude: slowInstall,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });

    await manager.snapshot();
    expect(receivedInstallTimeouts).toContain(4_000);
  });
});
