import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeAntigravityLocalPlan } from '../src/harnesses/credentials.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seedAgyToken(dir: string): void {
  const tokenDir = join(dir, '.gemini', 'antigravity-cli');
  mkdirSync(tokenDir, { recursive: true });
  writeFileSync(
    join(tokenDir, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { refresh_token: 'rt-timeout-test' },
      id_token_email: 't@example.invalid',
    }),
  );
}

function writeFakeAgyCli(dir: string, initializeDelayMs: number): string {
  const scriptPath = join(dir, 'fake-agy.mjs');
  const body = `#!${process.execPath}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'initialize') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { agentCapabilities: { _meta: { antigravity: { tier: true } } } },
        }) + '\\n');
      }, ${initializeDelayMs});
    } else if (msg.method === 'authenticate') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { _meta: { antigravity: { tier: { name: 'Google AI Pro' } } } },
      }) + '\\n');
    }
  }
});
`;
  writeFileSync(scriptPath, body, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('probeAntigravityLocalPlan timeout budget', () => {
  it('allows a real-world ~5.5s ACP tier lookup to finish instead of clamping at 5s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-plan-timeout-'));
    tempDirs.push(dir);
    seedAgyToken(dir);
    const cmd = writeFakeAgyCli(dir, 5_500);

    const plan = await probeAntigravityLocalPlan(cmd, { HOME: dir }, { timeoutMs: 12_000 });
    expect(plan).toBe('Google AI Pro');
  }, 20_000);

  it('still bounds default timeout above 5s without hanging on a silent child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-plan-hang-'));
    tempDirs.push(dir);
    seedAgyToken(dir);
    const scriptPath = join(dir, 'silent-agy.mjs');
    writeFileSync(scriptPath, `#!${process.execPath}\nprocess.stdin.on("data", () => {});\n`, {
      mode: 0o755,
    });
    chmodSync(scriptPath, 0o755);

    const start = Date.now();
    const plan = await probeAntigravityLocalPlan(scriptPath, { HOME: dir }, { timeoutMs: 6_000 });
    const elapsed = Date.now() - start;
    expect(plan).toBeUndefined();
    // With the old 5s clamp this returns at <=5.2s; new budget honors ~6s request (below 15s cap).
    expect(elapsed).toBeGreaterThanOrEqual(5_400);
    expect(elapsed).toBeLessThan(9_000);
  }, 15_000);

  it('never emits unhandled EPIPE when the child closes stdin before replying on stdout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-epipe-'));
    tempDirs.push(dir);
    seedAgyToken(dir);
    const scriptPath = join(dir, 'close-stdin-reply.mjs');
    const body = `#!${process.execPath}
import fs from 'node:fs';
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.includes('initialize')) {
    buf = '';
    try { fs.closeSync(0); } catch {}
    fs.writeSync(1, JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { agentCapabilities: { _meta: { antigravity: { tier: true } } } },
    }) + '\\n');
    setTimeout(() => process.exit(0), 800);
  }
});
`;
    writeFileSync(scriptPath, body, { mode: 0o755 });
    chmodSync(scriptPath, 0o755);

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);
    try {
      const plan = await probeAntigravityLocalPlan(scriptPath, { HOME: dir }, { timeoutMs: 4_000 });
      expect(plan).toBeUndefined();
      await new Promise((r) => setTimeout(r, 150));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  }, 10_000);
});
