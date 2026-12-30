import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { probeAccountModels } from '../src/engine/oar/runner-accounts/model-probe-cache.js';
import {
  type ProbeAccountContext,
  probeRunnerAccount,
} from '../src/engine/oar/runner-accounts/probe.js';
import type {
  RunnerAccountRuntime,
  RunnerAccountVendor,
  StoredAccountMeta,
} from '../src/engine/oar/runner-accounts/types.js';
import { RUNNER_ACCOUNT_VENDORS } from '../src/engine/oar/runner-accounts/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Antigravity probe negative cache and listModels single-flight deduplication', () => {
  test('deduplicates concurrent listModels across N accounts sharing the same binary fingerprint into 1 invocation', async () => {
    const dir = makeTempDir('cairn-agy-sf-');
    const fakeBin = join(dir, 'agy');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const listModels = vi.fn(async () => {
      await gate;
      return {
        kind: 'ok' as const,
        models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }],
      };
    });
    const runtime: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: fakeBin,
        version: '0.10.0',
      }),
      listModels,
    };
    const availableInst = {
      kind: 'available' as const,
      via: 'executable' as const,
      command: fakeBin,
      version: '0.10.0',
    };
    const modelProbeCache = new Map<string, string>();

    const promises = Array.from({ length: 5 }, (_, idx) =>
      probeAccountModels({
        vendor: 'antigravity',
        accountId: `acct_${idx + 1}`,
        identity: `user${idx + 1}@example.com`,
        forceRefresh: false,
        earlyIdentityChanged: false,
        runtime,
        availableInst,
        probeEnv: { HOME: join(dir, `h${idx + 1}`) },
        probeTimeoutMs: 5_000,
        catalogCache: undefined,
        modelProbeCache,
        isCurrentProbe: () => true,
        state: 'signed-in',
        reason: 'ok',
        probeFailures: [],
        withTimeout: async (p) => await p,
        isAuthRejection: () => false,
        failureReason: () => 'cli-crash',
      }),
    );

    await Promise.resolve();
    release?.();
    const results = await Promise.all(promises);

    expect(listModels).toHaveBeenCalledTimes(1);
    for (const res of results) {
      expect(res.state).toBe('signed-in');
      expect(res.models?.length).toBeGreaterThan(0);
    }
  });

  test('negative-caches plan probe failures with backoff and stops retrying on auth-rejected until cache clear', async () => {
    const dir = makeTempDir('cairn-agy-neg-cache-');
    const acctHome = join(dir, 'acct-home');
    const agyDir = join(acctHome, '.gemini', 'antigravity-cli');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'antigravity-oauth-token-unified'),
      JSON.stringify({ email: 'neg@example.com', access_token: 'tok' }),
      'utf8',
    );

    const counterFile = join(dir, 'count.txt');
    writeFileSync(counterFile, '0', 'utf8');
    const modeFile = join(dir, 'mode.txt');
    writeFileSync(modeFile, 'timeout', 'utf8');

    const fakeBin = join(dir, 'fake-agy.mjs');
    writeFileSync(
      fakeBin,
      [
        `#!${process.execPath}`,
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const n = Number(readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;`,
        `writeFileSync(${JSON.stringify(counterFile)}, String(n), 'utf8');`,
        `const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();`,
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (mode === "timeout") return;',
        '  if (msg.id === 1) {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentCapabilities: { _meta: { antigravity: { tier: true } } } } }) + "\\n");',
        '  } else if (msg.id === 2) {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32001, message: "You are not logged into Antigravity" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );

    let nowMs = 1_000_000;
    const meta: StoredAccountMeta = {
      id: 'acct_neg',
      label: 'Neg',
      paused: false,
    };
    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [
        v,
        v === 'antigravity'
          ? {
              installation: async () => ({
                kind: 'available' as const,
                via: 'executable' as const,
                command: fakeBin,
                version: '0.10.0',
              }),
              authStatus: async () => ({
                kind: 'logged_in' as const,
                source: 'agy',
                account: { email: 'neg@example.com' },
              }),
            }
          : { installation: async () => ({ kind: 'not_found' as const }) },
      ]),
    ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;

    const antigravityPlanCache = new Map();
    const ctx: ProbeAccountContext = {
      runtimes,
      vendors: RUNNER_ACCOUNT_VENDORS.reduce(
        (acc, v) => {
          acc[v] = {
            activeAccountId: null,
            accounts: v === 'antigravity' ? { [meta.id]: meta } : {},
            order: [],
          };
          return acc;
        },
        {} as ProbeAccountContext['vendors'],
      ),
      disableHostProbes: false,
      probeTimeoutMs: 300,
      usageProbeTimeoutMs: 300,
      now: () => nowMs,
      accountGenerations: new Map(),
      lastProbedUsage: new Map(),
      lastProbedModels: new Map(),
      lastProbedStates: new Map(),
      lastLoggedStates: new Map(),
      antigravityPlanCache,
      accountCliEnv: () => ({ HOME: acctHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }),
      probeOpencodeAuth: async () => ({ kind: 'logged_out' }),
      saveState: () => undefined,
      log: undefined,
    };

    const inst = {
      kind: 'available' as const,
      via: 'executable' as const,
      command: fakeBin,
      version: '0.10.0',
    };

    await probeRunnerAccount(ctx, 'antigravity', meta, inst, undefined, { forceRefresh: false });
    expect(Number(readFileSync(counterFile, 'utf8'))).toBe(1);

    nowMs += 5_000;
    await probeRunnerAccount(ctx, 'antigravity', meta, inst, undefined, { forceRefresh: false });
    expect(Number(readFileSync(counterFile, 'utf8'))).toBe(1);

    nowMs += 60_000;
    writeFileSync(modeFile, 'auth-rejected', 'utf8');
    await probeRunnerAccount(ctx, 'antigravity', meta, inst, undefined, { forceRefresh: false });
    expect(Number(readFileSync(counterFile, 'utf8'))).toBe(2);

    nowMs += 86_400_000;
    await probeRunnerAccount(ctx, 'antigravity', meta, inst, undefined, { forceRefresh: false });
    expect(Number(readFileSync(counterFile, 'utf8'))).toBe(2);

    antigravityPlanCache.clear();
    await probeRunnerAccount(ctx, 'antigravity', meta, inst, undefined, { forceRefresh: false });
    expect(Number(readFileSync(counterFile, 'utf8'))).toBe(3);
  });
});
