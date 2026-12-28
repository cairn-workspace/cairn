import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const dirs: string[] = [];
const savedPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = savedPath;
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const FAKE_AGY = `
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HOME;
fs.appendFileSync(process.env.FAKE_AGY_CALLS, JSON.stringify({ args: process.argv.slice(2), home, gemini: process.env.GEMINI_HOME }) + '\\n');
const tokenFile = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
const token = fs.existsSync(tokenFile) ? JSON.parse(fs.readFileSync(tokenFile, 'utf8')) : null;
const args = process.argv.slice(2);
if (args[0] === '--help') { console.log('Usage of agy:\\n  acp   Start the Agent Client Protocol (ACP) stdio server'); process.exit(0); }
if (args[0] === '--version') { console.log('1.6.0'); process.exit(0); }
if (args[0] === 'models') {
  if (!token) { console.error('Please sign in to view available models.'); process.exit(1); }
  console.log('gemini-4-neon'); process.exit(0);
}
if (args[0] === '-p' && args[1] === '/usage') {
  const left = token.fake_left;
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: left }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 }] },
  ] } } }));
  process.exit(0);
}
if (args[0] === 'acp') {
  const rl = require('node:readline').createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
    if (req.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { tier: true } } }, authMethods: [{ id: 'oauth-personal', name: 'Google' }] });
    else if (req.method === 'authenticate') reply({ _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier' } } } });
  });
} else process.exit(0);
`;

describe('Antigravity holds two accounts on one machine', () => {
  test('each account reads its own login, identity and quota from its own home, never the real HOME', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-two-'));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const script = join(dir, 'fake-agy.cjs');
    const calls = join(dir, 'calls.jsonl');
    writeFileSync(calls, '');
    writeFileSync(script, FAKE_AGY);
    writeFileSync(
      join(bin, 'agy'),
      `#!/bin/sh\nFAKE_AGY_CALLS=${JSON.stringify(calls)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    );
    chmodSync(join(bin, 'agy'), 0o755);
    process.env.PATH = `${bin}:${savedPath}`;

    const runnerHome = join(dir, 'runner');
    const mgr = new RunnerAccountsManager({ home: runnerHome, probeTimeoutMs: 8000 });
    for (const [id, email, left] of [
      ['acct_one', 'one@example.com', 0.9],
      ['acct_two', 'two@example.com', 0.25],
    ] as const) {
      mgr.ensureAccount('antigravity', id, 'Antigravity');
      const cli = join(runnerHome, 'accounts', 'antigravity', id, '.gemini', 'antigravity-cli');
      mkdirSync(cli, { recursive: true });
      writeFileSync(
        join(cli, 'antigravity-oauth-token-unified'),
        JSON.stringify({ id_token_email: email, fake_left: left }),
      );
    }

    const snapshot = await mgr.snapshot({ manualRefresh: true });
    const accounts = snapshot.antigravity?.accounts ?? [];

    expect(accounts.map((a) => [a.id, a.state, a.identity])).toEqual([
      ['acct_one', 'signed-in', 'one@example.com'],
      ['acct_two', 'signed-in', 'two@example.com'],
    ]);
    expect(
      accounts.map((a) => a.usage?.windows.find((w) => w.id === 'gemini-weekly')?.usedPercent),
    ).toEqual([10, 75]);
    const realHome = process.env.HOME;
    const seen = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; home: string; gemini: string })
      .filter((call) => call.gemini !== undefined);
    const usageHomes = new Set(seen.filter((c) => c.args[0] === '-p').map((c) => c.home));
    expect(usageHomes.size).toBe(2);
    for (const call of seen) {
      expect(call.home).not.toBe(realHome);
      expect(call.home.startsWith(join(runnerHome, 'accounts', 'antigravity'))).toBe(true);
      expect(call.gemini).toBe(join(call.home, '.gemini'));
    }
  });
});
