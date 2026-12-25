import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import * as oarRuntime from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('local fast auth probes', () => {
  test('probeCodexLocalAuth extracts email, accountId, and plan from auth.json JWT', () => {
    const home = makeTempDir('cairn-codex-fast-');
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      join(codexHome, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d',
          id_token: makeJwt({
            email: 'user@example.com',
            'https://api.openai.com/auth': {
              chatgpt_account_id: 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d',
              chatgpt_plan_type: 'plus',
            },
          }),
        },
      }),
    );

    const probeCodexLocalAuth = (oarRuntime as Record<string, unknown>).probeCodexLocalAuth as (
      env: Record<string, string>,
    ) => {
      loggedIn: boolean;
      email?: string;
      accountId?: string;
      plan?: string;
      fingerprintPaths: string[];
    };

    expect(typeof probeCodexLocalAuth).toBe('function');
    const res = probeCodexLocalAuth({ HOME: home });
    expect(res.loggedIn).toBe(true);
    expect(res.email).toBe('user@example.com');
    expect(res.accountId).toBe('dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d');
    expect(res.plan).toBe('plus');
    expect(res.fingerprintPaths).toContain(join(codexHome, 'auth.json'));
  });

  test('probeCodexLocalAuth fails closed when config.toml uses keyring store', () => {
    const home = makeTempDir('cairn-codex-keyring-');
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n');
    writeFileSync(
      join(codexHome, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'acct-1',
          id_token: makeJwt({ email: 'user@example.com' }),
        },
      }),
    );

    const probeCodexLocalAuth = (oarRuntime as Record<string, unknown>).probeCodexLocalAuth as (
      env: Record<string, string>,
    ) => { loggedIn: boolean; email?: string };

    expect(typeof probeCodexLocalAuth).toBe('function');
    expect(probeCodexLocalAuth({ HOME: home }).loggedIn).toBe(false);
  });

  test('probeClaudeLocalAuth reads emailAddress from .claude.json when credentials exist', () => {
    const home = makeTempDir('cairn-claude-fast-');
    const claudeDir = join(home, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok' } }),
    );
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        oauthAccount: { emailAddress: 'claude@example.com', displayName: 'Alice' },
      }),
    );

    const probeClaudeLocalAuth = (oarRuntime as Record<string, unknown>).probeClaudeLocalAuth as (
      env: Record<string, string>,
    ) => { loggedIn: boolean; email?: string; displayName?: string };

    expect(typeof probeClaudeLocalAuth).toBe('function');
    const res = probeClaudeLocalAuth({ HOME: home });
    expect(res.loggedIn).toBe(true);
    expect(res.email).toBe('claude@example.com');
  });

  test('probeCodebuddyLocalAuth detects local_storage userId without spawning CLI', () => {
    const home = makeTempDir('cairn-cb-fast-');
    const storageDir = join(home, '.codebuddy', 'local_storage');
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(
      join(storageDir, 'entry_demo.info'),
      JSON.stringify([{ userId: '8906dfe5-7d64-4478-8456-9ebbd36879d3', data: {} }]),
    );

    const probeCodebuddyLocalAuth = (oarRuntime as Record<string, unknown>)
      .probeCodebuddyLocalAuth as (env: Record<string, string>) => {
      loggedIn: boolean;
      accountId?: string;
    };

    expect(typeof probeCodebuddyLocalAuth).toBe('function');
    const res = probeCodebuddyLocalAuth({ HOME: home });
    expect(res.loggedIn).toBe(true);
    expect(res.accountId).toBe('8906dfe5-7d64-4478-8456-9ebbd36879d3');
  });
});
