import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BROWSER_AUTH_HEADER } from '@cairn/shared';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runServerCommand } from '../src/server-command.js';
import { ensureInitialOwnerPassword, ownerPasswordStartupRefusal } from '../src/server-owner.js';
import { createPairedDevice } from '../src/services/machines/paired-devices.js';
import { bootServer, type TestServer } from './helpers.js';

vi.setConfig({ testTimeout: 60_000 });

const serverDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(serverDir, '../..');
const OWNER = 'owner-password-token-0123456789abcdef';
const PASSWORD = 'correct horse battery';

let server: TestServer | null = null;
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  server?.dispose();
  server = null;
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function boot(options: Parameters<typeof bootServer>[0] = {}): TestServer {
  server = bootServer({ authToken: OWNER, ...options });
  return server;
}

function signIn(s: TestServer, password: string, peer = '203.0.113.7'): Promise<Response> {
  return Promise.resolve(
    s.app.request(
      '/api/auth/password',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [BROWSER_AUTH_HEADER]: '1',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ password }),
      },
      { incoming: { socket: { remoteAddress: peer } } },
    ),
  );
}

function setPassword(s: TestServer, headers: Record<string, string>): Promise<Response> {
  return Promise.resolve(
    s.app.request('/api/remote/sign-in-password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
}

function cookieOf(res: Response): string {
  const auth = res.headers.getSetCookie().find((line) => line.startsWith('cairn_auth='));
  return auth?.split(';')[0] ?? '';
}

describe('signing in to a server with its password', () => {
  test('the owner sets a password, and any browser signs in with it without another device', async () => {
    const s = boot();
    expect((await signIn(s, PASSWORD)).status).toBe(409);

    expect((await setPassword(s, { authorization: `Bearer ${OWNER}` })).status).toBe(204);
    expect(statSync(`${s.ctx.homeDir}/owner-password.json`).mode & 0o777).toBe(0o600);

    const res = await signIn(s, PASSWORD);
    expect(res.status).toBe(204);
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/^cairn_auth=.+/);
    const teams = await s.app.request('/api/teams', { headers: { cookie } });
    expect(teams.status).toBe(200);
  });

  test('a wrong password is refused, and repeated guesses are slowed', async () => {
    const s = boot();
    await setPassword(s, { authorization: `Bearer ${OWNER}` });
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await signIn(s, 'not the password')).status).toBe(401);
    }
    expect((await signIn(s, PASSWORD)).status).toBe(429);
    expect((await signIn(s, PASSWORD, '198.51.100.4')).status).toBe(204);
  });

  test('any signed-in member or paired device can set the password; a signed-out browser gets 401', async () => {
    const s = boot();
    const { token } = createPairedDevice(s.db, { teamId: s.team.id, name: 'Phone' });
    const device = { authorization: `Bearer ${token}` };
    const owner = { authorization: `Bearer ${OWNER}` };
    const state = async (headers: Record<string, string>) =>
      (await s.app.request('/api/remote/sign-in-password', { headers })).json();
    expect(await state(owner)).toEqual({ available: true, set: false });
    expect(await state(device)).toEqual({ available: true, set: false });
    expect((await setPassword(s, {})).status).toBe(401);
    expect((await signIn(s, PASSWORD)).status).toBe(409);
    expect((await setPassword(s, device)).status).toBe(204);
    expect(await state(device)).toEqual({ available: true, set: true });
    expect(await state(owner)).toEqual({ available: true, set: true });
  });

  test('changing the password signs out other password sessions and keeps the one that changed it', async () => {
    const s = boot();
    await setPassword(s, { authorization: `Bearer ${OWNER}` });
    const stolen = cookieOf(await signIn(s, PASSWORD));
    const mine = cookieOf(await signIn(s, PASSWORD, '198.51.100.4'));
    const changed = await s.app.request('/api/remote/sign-in-password', {
      method: 'PUT',
      headers: {
        cookie: mine,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ password: 'a different password' }),
    });
    expect(changed.status).toBe(204);
    const renewed = cookieOf(changed);
    expect(renewed).toMatch(/^cairn_auth=.+/);
    expect((await s.app.request('/api/teams', { headers: { cookie: stolen } })).status).toBe(401);
    expect((await s.app.request('/api/teams', { headers: { cookie: renewed } })).status).toBe(200);
  });

  test('a password session writes on a server the Mac app hosts', async () => {
    const s = boot({ ownerChannel: { key: 'channel-key' } });
    await setPassword(s, {
      authorization: `Bearer ${OWNER}`,
      'x-cairn-owner-channel': 'channel-key',
    });
    const cookie = cookieOf(await signIn(s, PASSWORD));
    const res = await s.app.request('/api/projects', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ name: 'From a phone' }),
    });
    expect(res.status).toBe(201);
  });

  test('cairn password prints a new password that signs in', async () => {
    const s = boot();
    let out = '';
    const code = runServerCommand(['password'], {
      env: { CAIRN_HOME: s.ctx.homeDir },
      writeOut: (text) => {
        out += text;
      },
      writeErr: () => undefined,
    });
    expect(code).toBe(0);
    const printed = /New sign-in password: (\S+)/.exec(out)?.[1] ?? '';
    expect((await signIn(s, printed)).status).toBe(204);
  });
});

describe('sign-in never waits on another device', () => {
  test('the approval and access-token sign-in routes are gone', async () => {
    const s = boot();
    const owner = { authorization: `Bearer ${OWNER}` };
    const json = { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' };
    const gone = [
      ['POST', '/api/remote/pair/request', json, { name: 'Chrome' }],
      ['POST', '/api/remote/pair/claim', json, { id: 'x', secret: 'y' }],
      ['GET', '/api/remote/pairing-requests', owner, undefined],
      ['POST', '/api/remote/pairing-requests/x/approve', owner, undefined],
      ['POST', '/api/auth/session', { ...owner, [BROWSER_AUTH_HEADER]: '1' }, undefined],
    ] as const;
    for (const [method, path, headers, body] of gone) {
      const res = await s.app.request(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect([401, 404], `${method} ${path}`).toContain(res.status);
      expect(res.headers.get('set-cookie') ?? '', `${method} ${path}`).not.toContain('cairn_auth=');
    }
  });
});

function tempDir(): string {
  const dir = makeTestTempDir('cairn-password-env-');
  dirs.push(dir);
  return dir;
}

function bootProcess(env: Record<string, string | undefined>, existingHome?: string) {
  const home = existingHome ?? tempDir();
  const webDir = tempDir();
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>cairn</title>');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      CAIRN_HOME: home,
      CAIRN_WEB_DIR: webDir,
      CAIRN_TOKEN: undefined,
      CAIRN_REQUIRE_TOKEN: undefined,
      CAIRN_PASSWORD: undefined,
      CAIRN_AUTH: undefined,
      HOST: '127.0.0.1',
      PORT: '0',
      ...env,
    },
  });
  children.push(child);
  let collected = '';
  child.stdout?.on('data', (chunk) => {
    collected += chunk;
  });
  child.stderr?.on('data', (chunk) => {
    collected += chunk;
  });
  const exited = new Promise<number | null>((done) => child.on('close', (code) => done(code)));
  return {
    child,
    home,
    output: () => collected,
    exited,
    port: () => {
      const online = collected.split('\n').find((line) => line.includes('cairn-server online'));
      const port = online === undefined ? undefined : /"port":(\d+)/.exec(online)?.[1];
      if (port === undefined) throw new Error(`server reported no listening port:\n${collected}`);
      return Number(port);
    },
    untilOnline: async () => {
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        if (collected.includes('cairn-server online')) return;
        await new Promise((tick) => setTimeout(tick, 100));
      }
      throw new Error(`server never came online:\n${collected}`);
    },
  };
}

describe('CAIRN_PASSWORD first-boot initialization', () => {
  test('initializes owner-password.json on first boot under CAIRN_REQUIRE_TOKEN=1 without logging the secret', async () => {
    const initialPassword = 'initial-container-password-123';
    const booted = bootProcess({
      CAIRN_REQUIRE_TOKEN: '1',
      CAIRN_TOKEN: OWNER,
      CAIRN_PASSWORD: initialPassword,
    });
    await booted.untilOnline();
    expect(statSync(join(booted.home, 'owner-password.json')).mode & 0o777).toBe(0o600);
    expect(booted.output()).not.toContain(initialPassword);

    const base = `http://127.0.0.1:${booted.port()}`;
    const res = await fetch(`${base}/api/auth/password`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({ password: initialPassword }),
    });
    expect(res.status).toBe(204);
  });

  test('preserves an existing password when CAIRN_PASSWORD is also set', async () => {
    const home = tempDir();
    const changedPassword = 'changed-in-settings-password';
    writeOwnerPassword(home, changedPassword);

    expect(ownerPasswordStartupRefusal(home, { CAIRN_PASSWORD: 'short' })).toBeNull();
    expect(
      ensureInitialOwnerPassword(home, { CAIRN_PASSWORD: 'initial-container-password-123' }),
    ).toBe('preserved');

    const s = boot({ homeDir: home });
    expect((await signIn(s, changedPassword)).status).toBe(204);
    expect((await signIn(s, 'initial-container-password-123')).status).toBe(401);
  });

  test('refuses a short CAIRN_PASSWORD on fresh boot without writing data or leaking the password', async () => {
    const shortBoot = bootProcess({
      CAIRN_REQUIRE_TOKEN: '1',
      CAIRN_TOKEN: OWNER,
      CAIRN_PASSWORD: 'shortpw',
    });
    const shortCode = await Promise.race([
      shortBoot.exited,
      shortBoot.untilOnline().then(() => 'online' as const),
    ]);
    expect(shortCode).toBe(1);
    expect(shortBoot.output()).toContain('CAIRN_PASSWORD');
    expect(shortBoot.output()).not.toContain('shortpw');
    expect(shortBoot.output()).not.toContain('cairn-server online');
    expect(existsSync(join(shortBoot.home, 'owner-password.json'))).toBe(false);
    expect(existsSync(join(shortBoot.home, 'server'))).toBe(false);

    const longPassword = 'x'.repeat(257);
    const longRefusal = ownerPasswordStartupRefusal(tempDir(), { CAIRN_PASSWORD: longPassword });
    expect(longRefusal).toContain('CAIRN_PASSWORD');
    expect(longRefusal).not.toContain(longPassword);
  });

  test('treats empty CAIRN_PASSWORD as unset on fresh boot', () => {
    const home = tempDir();
    expect(ownerPasswordStartupRefusal(home, { CAIRN_PASSWORD: '' })).toBeNull();
    expect(ensureInitialOwnerPassword(home, { CAIRN_PASSWORD: '' })).toBe('unset');
    expect(existsSync(join(home, 'owner-password.json'))).toBe(false);
  });

  test('Dockerfile installs cairn CLI onto container PATH for password/token commands', () => {
    const dockerfile = readFileSync(join(repoRoot, 'infra', 'docker', 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/\/usr\/local\/bin\/cairn(?:\s|"|')/);
  });
});
