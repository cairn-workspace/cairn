import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityRuntime } from '@botiverse/oar';
import { afterEach, describe, expect, it } from 'vitest';
import { accountDirFor, accountEnvFor, accountProbeEnvFor } from '../src/account-env.js';

const FAKE_AGY = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const argv = process.argv.slice(2);
const flag = argv.indexOf('--gemini-dir');
const geminiDir = flag >= 0 ? argv[flag + 1] : join(process.env.HOME, '.gemini');
let token = null;
try { token = readFileSync(join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'); } catch {}
appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({
  argv,
  geminiDir,
  tokenRead: token,
  forceFileStore: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
}) + '\\n');
process.exit(1);
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cairn-agy-isolation-'));
  roots.push(root);
  return root;
}

function seedToken(home: string, accountId: string): void {
  const dir = join(accountDirFor(home, 'antigravity', accountId), '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'antigravity-oauth-token'), `login-of-${accountId}`);
}

async function spawnAgyFor(root: string, home: string, accountId: string): Promise<unknown> {
  const command = join(root, 'agy');
  const log = join(root, `spawn-${accountId}.log`);
  writeFileSync(command, FAKE_AGY);
  chmodSync(command, 0o755);
  process.env.FAKE_AGY_LOG = log;
  const env = { ...process.env, ...accountEnvFor(home, 'antigravity', accountId) };
  await antigravityRuntime
    .session(
      { kind: 'available', via: 'executable', command } as never,
      { cwd: root, env } as never,
      {} as never,
    )
    .catch(() => undefined);
  return JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1) ?? 'null');
}

describe('each Antigravity account runs agy against its own login location', () => {
  it('account B reads only the credential directory of account B', async () => {
    const root = makeRoot();
    const home = join(root, 'cairn-home');
    seedToken(home, 'acct-a');
    seedToken(home, 'acct-b');

    const spawnedForB = (await spawnAgyFor(root, home, 'acct-b')) as {
      argv: string[];
      geminiDir: string;
      tokenRead: string | null;
      forceFileStore: string;
    };

    expect(spawnedForB.argv).toContain('--gemini-dir');
    expect(spawnedForB.geminiDir).toBe(
      join(accountDirFor(home, 'antigravity', 'acct-b'), '.gemini'),
    );
    expect(spawnedForB.tokenRead).toBe('login-of-acct-b');
    expect(JSON.stringify(spawnedForB)).not.toContain('acct-a');
    expect(spawnedForB.forceFileStore).toBe('1');
  });

  it('two accounts get two different credential locations', () => {
    const home = makeRoot();
    const a = accountEnvFor(home, 'antigravity', 'acct-a');
    const b = accountEnvFor(home, 'antigravity', 'acct-b');
    expect(a.GEMINI_HOME).not.toBe(b.GEMINI_HOME);
  });

  it('status and usage queries (which agy only answers per HOME) see the same location as the session', () => {
    const home = makeRoot();
    const session = accountEnvFor(home, 'antigravity', 'acct-b');
    const probe = accountProbeEnvFor(home, 'antigravity', 'acct-b');
    expect(probe.HOME).toBe(accountDirFor(home, 'antigravity', 'acct-b'));
    expect(join(probe.HOME ?? '', '.gemini')).toBe(session.GEMINI_HOME);
    expect(accountEnvFor(home, 'antigravity', 'acct-b').HOME).toBeUndefined();
  });
});
