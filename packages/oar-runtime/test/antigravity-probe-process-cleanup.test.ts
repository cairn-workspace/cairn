import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeAntigravityLocalPlanStatus } from '../src/harnesses/credentials.js';

const tempDirs: string[] = [];
const leakedPids: number[] = [];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

afterEach(() => {
  for (const pid of leakedPids.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedAgyToken(dir: string): void {
  const tokenDir = join(dir, '.gemini', 'antigravity-cli');
  mkdirSync(tokenDir, { recursive: true });
  writeFileSync(
    join(tokenDir, 'antigravity-oauth-token'),
    JSON.stringify({
      token: { access_token: 'test-token' },
      id_token_email: 't@example.invalid',
    }),
  );
}

describe.skipIf(process.platform === 'win32')(
  'probeAntigravityLocalPlanStatus subprocess tree teardown',
  () => {
    it('terminates both a SIGTERM-ignoring probe child and its grandchild on timeout', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-probe-cleanup-'));
      tempDirs.push(dir);
      seedAgyToken(dir);
      const pidFile = join(dir, 'pids.json');
      const scriptPath = join(dir, 'stubborn-agy.mjs');
      writeFileSync(
        scriptPath,
        `#!${process.execPath}
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
const grandchild = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
});
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }));
setInterval(() => {}, 1000);
`,
        { mode: 0o755 },
      );
      chmodSync(scriptPath, 0o755);

      const res = await probeAntigravityLocalPlanStatus(
        scriptPath,
        { HOME: dir },
        { timeoutMs: 400 },
      );
      expect(res).toEqual({ kind: 'timeout' });

      const { childPid, grandchildPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
        childPid: number;
        grandchildPid: number;
      };
      leakedPids.push(childPid, grandchildPid);

      await new Promise((r) => setTimeout(r, 150));
      expect(isPidAlive(childPid)).toBe(false);
      expect(isPidAlive(grandchildPid)).toBe(false);
    }, 15_000);

    it('terminates grandchild helpers after a successful plan response', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-probe-ok-'));
      tempDirs.push(dir);
      seedAgyToken(dir);
      const pidFile = join(dir, 'pids-ok.json');
      const scriptPath = join(dir, 'ok-with-grandchild-agy.mjs');
      writeFileSync(
        scriptPath,
        `#!${process.execPath}
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const grandchild = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
});
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }));
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { _meta: { antigravity: { tier: { name: 'Google AI Ultra' } } } },
      }) + '\\n');
    }
  }
});
`,
        { mode: 0o755 },
      );
      chmodSync(scriptPath, 0o755);

      const res = await probeAntigravityLocalPlanStatus(
        scriptPath,
        { HOME: dir },
        { timeoutMs: 5_000 },
      );
      expect(res).toEqual({ kind: 'ok', plan: 'Google AI Ultra' });

      const { childPid, grandchildPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
        childPid: number;
        grandchildPid: number;
      };
      leakedPids.push(childPid, grandchildPid);

      await new Promise((r) => setTimeout(r, 150));
      expect(isPidAlive(childPid)).toBe(false);
      expect(isPidAlive(grandchildPid)).toBe(false);
    }, 15_000);
  },
);
