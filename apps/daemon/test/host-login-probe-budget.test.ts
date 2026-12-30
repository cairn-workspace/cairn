import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountUsageSnapshot } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('host-login discovery probe timeout budget', () => {
  test('caps unmanaged host-login authStatus probe to probeTimeoutMs instead of usageProbeTimeoutMs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-host-probe-budget-'));
    tempDirs.push(home);
    const unavailable: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };
    const receivedAuthTimeouts: Array<number | undefined> = [];
    const slowCursor: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/cursor',
        version: '2.0.0',
      }),
      authStatus: async (_inst, options) => {
        receivedAuthTimeouts.push(options?.timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, options?.timeoutMs ?? 500));
        return { kind: 'logged_out', source: 'mock' };
      },
      accountUsage: async (): Promise<AccountUsageSnapshot> => ({
        kind: 'available',
        rateLimited: false,
        windows: [],
      }),
    };

    const manager = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 60,
      usageProbeTimeoutMs: 5_000,
      runtimes: {
        claude: unavailable,
        cursor: slowCursor,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });

    const start = Date.now();
    await manager.snapshot();
    const elapsed = Date.now() - start;

    expect(receivedAuthTimeouts).toContain(60);
    expect(elapsed).toBeLessThan(1_000);
  });
});
