import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accountProbeEnvFor,
  probeAntigravityLocalEmail,
  probeAntigravityLocalPlan,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s284 cross-platform Antigravity email and plan parity', () => {
  test('probeAntigravityLocalEmail decodes darwin go-keyring-base64 Keychain payload', () => {
    const home = makeTempDir('s284-agy-home-');
    const encoded = `go-keyring-base64:${Buffer.from(
      JSON.stringify({
        auth_method: 'consumer',
        unified: true,
        id_token_email: 'mac-mini@example.com',
      }),
      'utf8',
    ).toString('base64')}`;
    const calls: string[] = [];
    const email = probeAntigravityLocalEmail(
      { HOME: home },
      {
        platform: 'darwin',
        allowDefaultKeychain: true,
        readMacKeychainSecret: (service, account) => {
          calls.push(`${service}:${account}`);
          return service === 'gemini' && account === 'antigravity-unified' ? encoded : undefined;
        },
      },
    );
    expect(email).toBe('mac-mini@example.com');
    expect(calls).toEqual(['gemini:antigravity-unified']);
  });

  test('probeAntigravityLocalPlan queries ACP terminal-login tier even when acp-auth-state.json is absent', async () => {
    const dir = makeTempDir('s284-agy-acp-');
    const home = join(dir, 'home');
    const agyDir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'antigravity-oauth-token-unified'),
      JSON.stringify({ email: 'ultra@example.com', access_token: 'tok' }),
      'utf8',
    );
    const scriptPath = join(dir, 'fake-agy.cjs');
    const bin = join(dir, 'fake-agy');
    writeFileSync(
      scriptPath,
      `const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { antigravity: { tier: true } } },
        authMethods: [{ id: 'oauth-personal', name: 'Google' }],
      },
    }) + '\\n');
  } else if (req.method === 'authenticate' && req.params?.methodId === 'terminal-login') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier' } } } },
    }) + '\\n');
  }
});
`,
    );
    writeFileSync(
      bin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    );
    chmodSync(bin, 0o755);

    const plan = await probeAntigravityLocalPlan(bin, { HOME: home }, { timeoutMs: 3000 });
    expect(plan).toBe('Google AI Ultra');
  });

  test('RunnerAccountsManager captures Antigravity plan via ACP and retains cached identity/plan across transient partial probes', async () => {
    const dir = makeTempDir('s284-mgr-');
    const runnerHome = join(dir, 'runner');
    const scriptPath = join(dir, 'fake-agy.cjs');
    const fakeBin = join(dir, 'fake-agy');
    writeFileSync(
      scriptPath,
      `const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { antigravity: { tier: true } } },
        authMethods: [{ id: 'oauth-personal', name: 'Google' }],
      },
    }) + '\\n');
  } else if (req.method === 'authenticate') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } } },
    }) + '\\n');
  }
});
`,
    );
    writeFileSync(
      fakeBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    );
    chmodSync(fakeBin, 0o755);

    let probeCount = 0;
    const mgr = new RunnerAccountsManager({
      home: runnerHome,
      runtimes: {
        claude: { installation: async () => ({ kind: 'not_found' }) },
        codex: { installation: async () => ({ kind: 'not_found' }) },
        devin: { installation: async () => ({ kind: 'not_found' }) },
        opencode: { installation: async () => ({ kind: 'not_found' }) },
        antigravity: {
          installation: async () => ({ kind: 'available', via: 'executable', command: fakeBin }),
          authStatus: async (_installation, opts) => {
            if (opts?.env?.GEMINI_HOME === undefined) return { kind: 'logged_out', source: 'agy' };
            probeCount += 1;
            return probeCount === 1
              ? { kind: 'logged_in', source: 'agy', account: { email: 'parity@example.com' } }
              : { kind: 'logged_in', source: 'agy' };
          },
          accountUsage: async () => ({
            kind: 'available',
            rateLimited: false,
            windows: [
              { id: 'gemini-weekly', label: 'gemini-weekly', usedRatio: 0.1 },
              { id: '3p-weekly', label: '3p-weekly', usedRatio: 0.8 },
            ],
          }),
          listModels: async () => ({
            kind: 'ok',
            models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4' }],
          }),
        },
      },
    });
    mgr.ensureAccount('antigravity', 'acct_1', 'Antigravity');
    const acctHome = accountProbeEnvFor(runnerHome, 'antigravity', 'acct_1').HOME;
    if (acctHome) {
      const acctAgyDir = join(acctHome, '.gemini', 'antigravity-cli');
      mkdirSync(acctAgyDir, { recursive: true });
      writeFileSync(
        join(acctAgyDir, 'antigravity-oauth-token-unified'),
        JSON.stringify({ email: 'parity@example.com', access_token: 'tok' }),
        'utf8',
      );
    }

    const firstSnap = await mgr.snapshot();
    expect(firstSnap.antigravity?.accounts[0]?.identity).toBe('parity@example.com');
    expect(firstSnap.antigravity?.accounts[0]?.plan).toBe('Google AI Pro');

    const reloaded = new RunnerAccountsManager({
      home: runnerHome,
      disableHostProbes: true,
      runtimes: {
        claude: { installation: async () => ({ kind: 'not_found' }) },
        codex: { installation: async () => ({ kind: 'not_found' }) },
        devin: { installation: async () => ({ kind: 'not_found' }) },
        opencode: { installation: async () => ({ kind: 'not_found' }) },
        antigravity: {
          installation: async () => ({ kind: 'available', via: 'executable', command: fakeBin }),
          authStatus: async () => ({ kind: 'logged_in', source: 'agy' }),
        },
      },
    });
    const secondSnap = await reloaded.snapshot();
    expect(secondSnap.antigravity?.accounts[0]?.identity).toBe('parity@example.com');
    expect(secondSnap.antigravity?.accounts[0]?.plan).toBe('Google AI Pro');
  });

  test.runIf(process.platform === 'darwin')(
    'reads live darwin Keychain / ACP email & tier cleanly without secrets on disk',
    async () => {
      let hasKeychain = false;
      try {
        execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'gemini'], {
          stdio: 'ignore',
        });
        hasKeychain = true;
      } catch {}
      if (!hasKeychain) return;
      const email = probeAntigravityLocalEmail({});
      expect(typeof email).toBe('string');
      expect(email).toContain('@');
    },
  );
});
