import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectQwenProviderAuth,
  discoverRuntimeSkills,
  probeOpencodeProviderAuth,
  probePiCliProviderAuth,
  probeQwenProviderAuth,
  readOpenCodeLocalAuthStore,
} from '../src/harnesses/provider-auth.js';
import type { AvailableInstallation } from '../src/harnesses/runtimes.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeXdgEnv(): { xdg: string; dir: string; env: Record<string, string> } {
  const xdg = mkdtempSync(join(tmpdir(), 'cairn-provider-auth-'));
  tempDirs.push(xdg);
  const dir = join(xdg, 'opencode');
  mkdirSync(dir, { recursive: true });
  return { xdg, dir, env: { XDG_DATA_HOME: xdg } };
}

const EXEC_INSTALL = {
  via: 'executable',
  path: '/usr/local/bin/fake-cli',
  version: '1.0.0',
} as never as AvailableInstallation;

const NON_EXEC_INSTALL = {
  via: 'module',
} as never as AvailableInstallation;

describe('readOpenCodeLocalAuthStore', () => {
  it('returns undefined when no store exists or files are malformed', () => {
    const { dir, env } = makeXdgEnv();
    expect(readOpenCodeLocalAuthStore(env)).toBeUndefined();
    writeFileSync(join(dir, 'auth.json'), '{not-json');
    expect(readOpenCodeLocalAuthStore(env)).toBeUndefined();
  });

  it('parses auth.json priorities, secrets, plans, and epoch seconds/ms expiry', () => {
    const { dir, env } = makeXdgEnv();
    writeFileSync(
      join(dir, 'auth.json'),
      JSON.stringify({
        empty: { email: 'no-secret@example.com' },
        anthropic: { apiKey: 'sk-1', expires: 1_800_000_000 },
        'opencode-go': {
          access: 'tok-go',
          email: 'go@example.com',
          expiresAt: 1_900_000_000_000,
        },
      }),
    );
    expect(readOpenCodeLocalAuthStore(env)).toEqual({
      email: 'go@example.com',
      displayName: 'go@example.com',
      plan: 'OpenCode Go',
      expiresAt: new Date(1_900_000_000_000).toISOString(),
    });
  });

  it('merges SQLite credential/account tables and fills gaps from auth.json', () => {
    const { dir, env } = makeXdgEnv();
    const db = new DatabaseSync(join(dir, 'opencode.db'));
    db.exec(`
      CREATE TABLE credential (integration_id TEXT, label TEXT, value TEXT, active INTEGER, time_updated INTEGER);
      CREATE TABLE account (id TEXT, email TEXT, url TEXT, token_expiry INTEGER, time_updated INTEGER);
      CREATE TABLE account_state (active_account_id TEXT);
    `);
    db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?)').run(
      'opencode-zen',
      'default',
      JSON.stringify({ token: 't1' }),
      1,
      100,
    );
    db.prepare('INSERT INTO account VALUES (?, ?, ?, ?, ?)').run(
      'acct-1',
      'older@example.com',
      'https://opencode.ai/console',
      1_750_000_000,
      200,
    );
    db.prepare('INSERT INTO account VALUES (?, ?, ?, ?, ?)').run(
      'acct-2',
      'active@example.com',
      'https://opencode.ai/console',
      1_850_000_000,
      100,
    );
    db.prepare('INSERT INTO account_state VALUES (?)').run('acct-2');
    db.close();

    writeFileSync(
      join(dir, 'auth.json'),
      JSON.stringify({ opencode: { access: 'tok', email: 'fallback@example.com' } }),
    );

    expect(readOpenCodeLocalAuthStore(env)).toEqual({
      email: 'active@example.com',
      displayName: 'active@example.com',
      plan: 'OpenCode Zen',
      expiresAt: new Date(1_850_000_000 * 1000).toISOString(),
    });
  });
});

describe('probeOpencodeProviderAuth', () => {
  it('short-circuits from local auth store without calling facade when createFacade is omitted', async () => {
    const { dir, env } = makeXdgEnv();
    writeFileSync(
      join(dir, 'auth.json'),
      JSON.stringify({ 'opencode-go': { token: 'abc', email: 'local@example.com' } }),
    );
    expect(await probeOpencodeProviderAuth(EXEC_INSTALL, { env })).toEqual({
      kind: 'logged_in',
      account: {
        email: 'local@example.com',
        displayName: 'local@example.com',
        plan: 'OpenCode Go',
      },
    });
  });

  it('merges facade provider info, handles logged_out, and falls back on facade errors', async () => {
    const { env } = makeXdgEnv();
    const close = vi.fn(async () => {});
    const configured = await probeOpencodeProviderAuth(EXEC_INSTALL, {
      env,
      createFacade: async () =>
        ({
          listProviders: async () => [
            { providerId: 'opencode-zen', label: 'default', configured: true },
          ],
          close,
        }) as never,
    });
    expect(configured).toEqual({
      kind: 'logged_in',
      account: { displayName: 'OpenCode Zen', plan: 'OpenCode Zen' },
    });
    expect(close).toHaveBeenCalledTimes(1);

    const loggedOut = await probeOpencodeProviderAuth(EXEC_INSTALL, {
      env,
      createFacade: async () =>
        ({
          listProviders: async () => [{ providerId: 'opencode', configured: false }],
          close: async () => {},
        }) as never,
    });
    expect(loggedOut).toEqual({ kind: 'logged_out' });

    const failed = await probeOpencodeProviderAuth(EXEC_INSTALL, {
      env,
      createFacade: async () => {
        throw new Error('daemon offline');
      },
    });
    expect(failed).toEqual({ kind: 'unknown', detail: 'daemon offline' });
  });
});

describe('qwen, pi-cli, and skill discovery probes', () => {
  it('guards non-executable installations and delegates qwen probe/connect', async () => {
    expect(await probeQwenProviderAuth(NON_EXEC_INSTALL)).toEqual([]);
    await expect(connectQwenProviderAuth(NON_EXEC_INSTALL, {} as never)).rejects.toThrow(
      /executable installation/,
    );

    const providers = await probeQwenProviderAuth(EXEC_INSTALL, {
      createFacade: async () =>
        ({
          listProviders: async () => [{ id: 'qwen-oauth' }],
        }) as never,
    });
    expect(providers).toEqual([{ id: 'qwen-oauth' }]);

    expect(
      await probeQwenProviderAuth(EXEC_INSTALL, {
        createFacade: async () => {
          throw new Error('boom');
        },
      }),
    ).toEqual([]);

    const connected = await connectQwenProviderAuth(
      EXEC_INSTALL,
      { providerId: 'qwen-oauth' } as never,
      {
        createFacade: async () =>
          ({
            connect: async () => ({ ok: true }),
          }) as never,
      },
    );
    expect(connected).toEqual({ ok: true });
  });

  it('filters configured pi-cli providers and tolerates per-provider status failures', async () => {
    const statuses = await probePiCliProviderAuth(EXEC_INSTALL, {
      createFacade: () =>
        ({
          loginProviders: () => [{ providerId: 'p1' }, { providerId: 'p2' }, { providerId: 'p3' }],
          status: async (id: string) => {
            if (id === 'p1') return { providerId: 'p1', configured: true };
            if (id === 'p2') throw new Error('timeout');
            return { providerId: 'p3', configured: false };
          },
        }) as never,
    });
    expect(statuses).toEqual([{ providerId: 'p1', configured: true }]);

    expect(
      await probePiCliProviderAuth(EXEC_INSTALL, {
        createFacade: () => {
          throw new Error('unavailable');
        },
      }),
    ).toEqual([]);
  });

  it('deduplicates, trims, and sorts discovered runtime skills across targets', async () => {
    const result = await discoverRuntimeSkills([
      {
        runtime: {
          id: 'r1',
          skills: async () => ({
            kind: 'ok',
            items: [
              { name: ' zeta ', path: '/a' },
              { name: '   ', path: '/empty' },
              { name: 'alpha', path: '/b' },
            ],
          }),
        } as never,
        installation: EXEC_INSTALL,
      },
      {
        runtime: {
          id: 'r2',
          skills: async () => ({
            kind: 'ok',
            items: [
              { name: 'alpha', path: '/dup' },
              { name: 'beta', path: '/c' },
            ],
          }),
        } as never,
        installation: EXEC_INSTALL,
      },
      {
        runtime: {
          id: 'r3',
          skills: async () => {
            throw new Error('failed');
          },
        } as never,
        installation: EXEC_INSTALL,
      },
    ]);
    expect(result.names).toEqual(['alpha', 'beta', 'zeta']);
    expect(result.entries.map((e) => e.path)).toEqual(['/b', '/c', '/a']);
  });
});
