import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCESS_TOKEN_FILE_NAME, ENV_VARS, formatAccessTokenFile } from '@cairn/shared';
import { Hono } from 'hono';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  insecureBindWarning,
  loadConfig,
  logTokenAuthStartup,
  tokenAuthStartupLines,
  warnInsecureBind,
} from '../src/config.js';
import { HttpError } from '../src/lib/errors.js';
import { registerTokenAuth } from '../src/lib/token-auth.js';
import { AUTH_COOKIE } from '../src/services/machines/browser-session.js';
import { assertDeviceActive } from '../src/services/machines/paired-devices.js';
import {
  bootServer,
  issueApiKey,
  ownBuildConversation,
  redeemTestPairing,
  req,
  type TestServer,
} from './helpers.js';

const TOKEN = 'cairn-test-token-0123456789abcdef';
const authHeaders = { authorization: `Bearer ${TOKEN}` };

function reqWith(
  s: TestServer,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('token auth: the protected surface (failure modes 1/2/6)', () => {
  test('on + no token -> /api/* 401 {error} same shape', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await req(s.app, 'GET', '/api/teams');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: unknown };
    expect(typeof body.error).toBe('string');
  });

  test('malformed authentication cookies are rejected as 401 without resolving a session', async () => {
    const app = new Hono();
    const resolveSession = vi.fn(() => null);
    registerTokenAuth(app, TOKEN, { resolveSession });
    app.get('/api/teams', (c) => c.json([]));

    const response = await app.request('/api/teams', {
      headers: { cookie: `${AUTH_COOKIE}=%` },
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(resolveSession).not.toHaveBeenCalled();
  });

  test('on + a wrong Bearer token -> 401', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await reqWith(s, 'GET', '/api/teams', { authorization: 'Bearer wrong-token' });
    expect(res.status).toBe(401);
  });

  test('on + the correct Bearer token -> 200 as usual (control group)', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await reqWith(s, 'GET', '/api/teams', authHeaders);
    expect(res.status).toBe(200);
  });

  test('a paired device is admitted on the same routes as the owner session', async () => {
    const s = bootServer({ authToken: TOKEN });
    try {
      const issued = await reqWith(s, 'POST', '/api/remote/pairing', authHeaders);
      expect(issued.status).toBe(201);
      const { code } = (await issued.json()) as { code: string };
      const paired = await redeemTestPairing(s.app, code, 'phone');
      expect(paired.status).toBe(201);
      const { token } = (await paired.json()) as { token: string };
      const deviceHeaders = { authorization: `Bearer ${token}` };

      const projectRes = await reqWith(s, 'POST', '/api/projects', authHeaders, { name: 'owned' });
      expect(projectRes.status).toBe(201);
      const { id: projectId } = (await projectRes.json()) as { id: string };

      const created = await reqWith(s, 'POST', '/api/skills', authHeaders, {
        name: 'import',
        description: 'Original description',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: import\ndescription: Original description\n---\n',
          },
        ],
      });
      expect(created.status).toBe(201);

      const started = await reqWith(s, 'POST', '/api/machine/enroll/start', {}, { name: 'runner' });
      expect(started.status).toBe(200);
      const { enrollId } = (await started.json()) as { enrollId: string };

      const routes: Array<[string, string, unknown?]> = [
        ['POST', '/api/machine/enroll/confirm', { enrollId }],
        ['PATCH', `/api/teams/${s.team.id}/routing-rules/coordinator`, { provider: 'openai' }],
        ['PATCH', `/api/teams/${s.team.id}/work-policies/session`, { tools: [] }],
        ['POST', `/api/teams/${s.team.id}/im/slack`, { appToken: 'xapp-1', botToken: 'xoxb-1' }],
        ['GET', `/api/teams/${s.team.id}/im/wechat/login/wx_test`],
        ['DELETE', `/api/teams/${s.team.id}/im/connections/c1`],
        ['POST', '/api/im/test', {}],
        ['POST', '/api/skills', { name: 'paired-skill', description: 'd', files: [] }],
        [
          'PUT',
          `/api/teams/${s.team.id}/skills/import`,
          { name: 'import', description: 'x', files: [] },
        ],
        ['POST', `/api/teams/${s.team.id}/skills/import`, { localPath: '/tmp' }],
        ['POST', `/api/teams/${s.team.id}/skills/import/refresh`, {}],
        ['POST', '/api/schedules', { name: 'x' }],
        ['PATCH', '/api/schedules/s1', { enabled: false }],
        ['DELETE', '/api/schedules/s1'],
        ['PATCH', `/api/teams/${s.team.id}`, { maxAutonomousMergesPerDay: 5 }],
        ['DELETE', `/api/projects/${projectId}`],
        ['POST', '/api/todos/t1/design/index.html/share'],
        ['DELETE', '/api/todos/t1/design/index.html/share'],
        ['POST', '/api/design-shares', {}],
      ];

      for (const [method, path, body] of routes) {
        const res = await reqWith(s, method, path, deviceHeaders, body);
        expect(res.status, `${method} ${path}`).not.toBe(403);
        expect(res.status, `${method} ${path}`).not.toBe(401);
      }

      expect(
        (await reqWith(s, 'GET', `/api/skills?teamId=${s.team.id}`, deviceHeaders)).status,
      ).toBe(200);
      expect(
        (await reqWith(s, 'GET', `/api/teams/${s.team.id}/routing-settings`, deviceHeaders)).status,
      ).toBe(200);
      expect((await reqWith(s, 'GET', '/api/schedules', deviceHeaders)).status).toBe(200);
      expect((await reqWith(s, 'GET', '/api/projects', deviceHeaders)).status).toBe(200);
    } finally {
      s.dispose();
    }
  });

  test('on + a non-stream endpoint with ?token= (correct value) -> 401 -- the query surface is only for the two streams', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await req(s.app, 'GET', `/api/teams?token=${TOKEN}`);
    expect(res.status).toBe(401);
    const post = await reqWith(
      s,
      'POST',
      `/api/projects?token=${TOKEN}`,
      { 'content-type': 'application/json' },
      { name: 'query-token-probe' },
    );
    expect(post.status).toBe(401);
  });
});

describe('token auth: the four exempt surfaces (failure modes 3/4/5/8)', () => {
  test('on + /api/machine/* with a machine credential (enroll Bearer apiKey) -> works as usual, no CAIRN_TOKEN needed', async () => {
    const s = bootServer({ authToken: TOKEN });
    const plaintext = await issueApiKey(s);
    const res = await reqWith(
      s,
      'POST',
      '/api/machine/enroll',
      { authorization: `Bearer ${plaintext}` },
      { teamId: s.team.id, name: 'lane-machine' },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token?: string };
    expect(typeof body.token).toBe('string');
    const me = await reqWith(s, 'GET', '/api/machine/me', {
      authorization: `Bearer ${body.token}`,
    });
    expect(me.status).toBe(200);
  });

  test('on + the OAuth callback without a token -> reachable (bad state returns 400 HTML error page)', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await req(s.app, 'GET', '/api/oauth/callback?code=x&state=bogus-state');
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('x-cairn-oauth-status')).toBe('error');
    expect(res.headers.get('x-cairn-oauth-reason')).toBe('state');
  });

  test('on + /_mp/* and the static SPA shell -> exempt (the 204 no-op and the non-secret UI)', async () => {
    const webDir = makeTestTempDir('cairn-token-spa-');
    tmpDirs.push(webDir);
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>shell</title>');
    const s = bootServer({ authToken: TOKEN, webDir });

    const shell = await req(s.app, 'GET', '/');
    expect(shell.status).toBe(200);
    expect(shell.headers.get('content-type')).toContain('text/html');
    const deep = await req(s.app, 'GET', '/app/resources/providers');
    expect(deep.status).toBe(200);
  });
});

async function streamTicket(s: TestServer): Promise<string> {
  const issued = await reqWith(s, 'POST', '/api/auth/stream-ticket', authHeaders);
  expect(issued.status).toBe(200);
  return ((await issued.json()) as { ticket: string }).ticket;
}

describe('token auth: SSE uses a short ticket, not the owner token', () => {
  test('off + POST /api/auth/stream-ticket mints a ticket and the stream opens', async () => {
    const s = bootServer({ authToken: null, pingIntervalMs: 50 });
    const issued = await req(s.app, 'POST', '/api/auth/stream-ticket');
    expect(issued.status).toBe(200);
    const { ticket } = (await issued.json()) as { ticket: string };
    const res = await Promise.resolve(
      s.app.request(`/api/teams/${s.team.id}/stream?ticket=${ticket}`),
    );
    expect(res.status).toBe(200);
    void res.body?.cancel().catch(() => {});
  });

  test('on + POST /api/auth/stream-ticket without a credential -> 401', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await req(s.app, 'POST', '/api/auth/stream-ticket');
    expect(res.status).toBe(401);
  });

  test('a ticket minted on one app instance does not open the stream on another', async () => {
    const a = bootServer({ authToken: TOKEN, pingIntervalMs: 50 });
    const b = bootServer({ authToken: TOKEN, pingIntervalMs: 50 });
    const ticket = await streamTicket(a);
    const res = await Promise.resolve(
      b.app.request(`/api/teams/${b.team.id}/stream?ticket=${ticket}`),
    );
    expect(res.status).toBe(401);
    void res.body?.cancel().catch(() => {});
  });

  test('on + the team stream refuses ?token= and opens with a ticket', async () => {
    const s = bootServer({ authToken: TOKEN, pingIntervalMs: 50 });
    const refused = await req(s.app, 'GET', `/api/teams/${s.team.id}/stream?token=${TOKEN}`);
    expect(refused.status).toBe(401);
    const ticket = await streamTicket(s);
    const res = await Promise.resolve(
      s.app.request(`/api/teams/${s.team.id}/stream?ticket=${ticket}`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    void res.body?.cancel().catch(() => {});
  });

  test('on + the conversation stream refuses ?token= and opens with a ticket', async () => {
    const s = bootServer({ authToken: TOKEN, pingIntervalMs: 50 });
    ownBuildConversation(s, 'conv-probe');
    const refused = await req(s.app, 'GET', `/api/conversations/conv-probe/stream?token=${TOKEN}`);
    expect(refused.status).toBe(401);
    const ticket = await streamTicket(s);
    const res = await Promise.resolve(
      s.app.request(`/api/conversations/conv-probe/stream?ticket=${ticket}`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    void res.body?.cancel().catch(() => {});
  });

  test('on + a stream endpoint with a wrong ?token= -> 401; a correct Bearer header -> admitted too', async () => {
    const s = bootServer({ authToken: TOKEN, pingIntervalMs: 50 });
    const bad = await req(s.app, 'GET', `/api/teams/${s.team.id}/stream?token=wrong`);
    expect(bad.status).toBe(401);
    const viaHeader = await reqWith(s, 'GET', `/api/teams/${s.team.id}/stream`, authHeaders);
    expect(viaHeader.status).toBe(200);
    void viaHeader.body?.cancel().catch(() => {});
  });
});

describe('protected-surface guard: path variants do not bypass (review hardening, Spec#4/5 + the encoded-prefix bypass family)', () => {
  test('on + case / double-slash variants without a token -> never reach the protected surface (404, not 200 data)', async () => {
    const s = bootServer({ authToken: TOKEN });
    for (const path of ['/API/teams', '//api/teams', '/api/../api/teams/']) {
      const res = await req(s.app, 'GET', path);
      expect(res.status, path).not.toBe(200);
    }
  });

  test('on + the encoded prefix /%61pi/teams without a token -> 401 (Hono getPath decodes with decodeURI and hits the protected route, the exemption check must not miss it)', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await req(s.app, 'GET', '/%61pi/teams');
    expect(res.status).toBe(401);
  });

  test('on + encoded-bypass family variants without a token -> 401 across the board (double encoding / mixed case / encoded suffix / encoded exempt surface)', async () => {
    const s = bootServer({ authToken: TOKEN });
    for (const path of [
      '/%2561pi/teams',
      '/%61PI/teams',
      '/api/%74eams',
      '/api/%6Fauth/callback?code=x&state=bogus',
    ]) {
      const res = await req(s.app, 'GET', path);
      expect(res.status, path).toBe(401);
    }
  });

  test('on + an encoded-prefix path with the correct Bearer -> the gate admits it, the Hono decoded route is reachable as usual (200)', async () => {
    const s = bootServer({ authToken: TOKEN });
    const res = await reqWith(s, 'GET', '/%61pi/teams', authHeaders);
    expect(res.status).toBe(200);
  });
});

const FILE_TOKEN = 'cairn-file-token-0123456789abcdef';

function writeTokenFile(home: string, token: string): void {
  writeFileSync(join(home, ACCESS_TOKEN_FILE_NAME), formatAccessTokenFile(token));
}

describe('#1708 token file fallback ($CAIRN_HOME/token, env wins)', () => {
  test('env unset + file present -> authToken = file value (same store `cairn token` prints)', () => {
    const home = makeTestTempDir('cairn-token-file-');
    tmpDirs.push(home);
    writeTokenFile(home, FILE_TOKEN);
    vi.stubEnv(ENV_VARS.home, home);
    vi.stubEnv(ENV_VARS.token, '');
    expect(loadConfig().authToken).toBe(FILE_TOKEN);
    vi.unstubAllEnvs();
  });

  test('env set + file present -> env wins (precedence unchanged)', () => {
    const home = makeTestTempDir('cairn-token-file-');
    tmpDirs.push(home);
    writeTokenFile(home, FILE_TOKEN);
    vi.stubEnv(ENV_VARS.home, home);
    vi.stubEnv(ENV_VARS.token, TOKEN);
    expect(loadConfig().authToken).toBe(TOKEN);
    vi.unstubAllEnvs();
  });

  test('file missing -> authToken null until ensureAccessToken generates one', () => {
    const home = makeTestTempDir('cairn-token-file-');
    tmpDirs.push(home);
    vi.stubEnv(ENV_VARS.home, home);
    vi.stubEnv(ENV_VARS.token, '');
    expect(loadConfig().authToken).toBeNull();
    vi.unstubAllEnvs();
  });

  test('file present but malformed -> startup fails fail-closed (never silently opens the API)', () => {
    const home = makeTestTempDir('cairn-token-file-');
    tmpDirs.push(home);
    writeFileSync(join(home, ACCESS_TOKEN_FILE_NAME), 'OTHER_KEY=x\n');
    vi.stubEnv(ENV_VARS.home, home);
    vi.stubEnv(ENV_VARS.token, '');
    expect(() => loadConfig()).toThrow(/token file/i);
    vi.unstubAllEnvs();
  });
});

describe('token startup guidance without credentials', () => {
  test('CAIRN_AUTH=off (no token) -> zero lines', () => {
    expect(tokenAuthStartupLines(loadConfig({ authToken: null, authOff: true }))).toEqual([]);
  });

  test('env source -> names the env var, the `cairn token` command, and safe login guidance', () => {
    vi.stubEnv(ENV_VARS.token, TOKEN);
    const lines = tokenAuthStartupLines(loadConfig({ host: '127.0.0.1' }));
    vi.unstubAllEnvs();
    const text = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(text).toContain(ENV_VARS.token);
    expect(text).toContain('cairn token');
    expect(text.includes(TOKEN)).toBe(false);
    expect(text.includes('#token=')).toBe(false);
  });

  test('local mode (requireToken off) -> directs the user to the CLI', () => {
    vi.stubEnv(ENV_VARS.token, TOKEN);
    const text = tokenAuthStartupLines(loadConfig({ requireToken: false })).join('\n');
    vi.unstubAllEnvs();
    expect(text.includes(TOKEN)).toBe(false);
    expect(text.includes('#token=')).toBe(false);
  });

  test('container mode (requireToken on) -> names the token source but never the value or the login link', () => {
    vi.stubEnv(ENV_VARS.token, TOKEN);
    const lines = tokenAuthStartupLines(loadConfig({ requireToken: true }));
    vi.unstubAllEnvs();
    const text = lines.join('\n');
    expect(text).toContain(ENV_VARS.token);
    expect(text).toContain('cairn token');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('/app#token=');
  });

  test('container mode + file source -> still no token value, no login link', () => {
    const home = makeTestTempDir('cairn-token-file-');
    tmpDirs.push(home);
    writeTokenFile(home, FILE_TOKEN);
    vi.stubEnv(ENV_VARS.home, home);
    vi.stubEnv(ENV_VARS.token, '');
    const text = tokenAuthStartupLines(loadConfig({ requireToken: true })).join('\n');
    vi.unstubAllEnvs();
    expect(text).toContain(ACCESS_TOKEN_FILE_NAME);
    expect(text).not.toContain(FILE_TOKEN);
    expect(text).not.toContain('/app#token=');
  });

  test('file source -> names the absolute token file path', () => {
    const home = makeTestTempDir('cairn-token-file-');
    tmpDirs.push(home);
    writeTokenFile(home, FILE_TOKEN);
    vi.stubEnv(ENV_VARS.home, home);
    vi.stubEnv(ENV_VARS.token, '');
    const lines = tokenAuthStartupLines(loadConfig());
    vi.unstubAllEnvs();
    expect(lines.join('\n')).toContain(join(home, ACCESS_TOKEN_FILE_NAME));
  });

  test.each(['127.0.0.1', '0.0.0.0', '::1', 'example.com'])(
    'startup logs contain no credentials for host %s',
    (host) => {
      const calls: string[] = [];
      logTokenAuthStartup(
        { info: (line) => calls.push(line) },
        loadConfig({ host, authToken: TOKEN }),
      );
      expect(calls.some((line) => line.includes(TOKEN) || line.includes('#token='))).toBe(false);
      expect(calls).toContain(
        'token auth enabled — run `cairn token` on this machine to print the owner token; browsers on this machine or your Tailscale network open as the owner, any other browser signs in with the server password (`cairn password`)',
      );
    },
  );

  test('logTokenAuthStartup emits exactly the lines; auth off emits nothing', () => {
    const calls: string[] = [];
    const stubLogger = {
      info: (msg: string) => {
        calls.push(msg);
      },
    };
    vi.stubEnv(ENV_VARS.token, TOKEN);
    logTokenAuthStartup(stubLogger, loadConfig());
    const expected = tokenAuthStartupLines(loadConfig());
    vi.unstubAllEnvs();
    expect(calls).toEqual(expected);
    calls.length = 0;
    logTokenAuthStartup(stubLogger, loadConfig({ authToken: null }));
    expect(calls).toEqual([]);
  });
});

describe('the bare-bind WARN (failure modes 9/10)', () => {
  test('an explicit 0.0.0.0 + no token -> the WARN copy; loopback / token set -> no WARN', () => {
    const warn = insecureBindWarning(loadConfig({ host: '0.0.0.0', authToken: null }));
    expect(warn).toMatch(/0\.0\.0\.0/);
    expect(warn).toMatch(/CAIRN_TOKEN/);
    expect(insecureBindWarning(loadConfig({ host: '127.0.0.1', authToken: null }))).toBeNull();
    expect(insecureBindWarning(loadConfig({ host: '0.0.0.0', authToken: TOKEN }))).toBeNull();
  });

  test('entry wiring: warnInsecureBind -> logger.warn fires exactly one line (a stub pin, guarding against wiring regression)', () => {
    const calls: string[] = [];
    const stubLogger = {
      warn: (msg: string) => {
        calls.push(msg);
      },
    };
    warnInsecureBind(stubLogger, loadConfig({ host: '0.0.0.0', authToken: null }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/0\.0\.0\.0/);
    warnInsecureBind(stubLogger, loadConfig({ host: '127.0.0.1', authToken: null }));
    warnInsecureBind(stubLogger, loadConfig({ host: '0.0.0.0', authToken: TOKEN }));
    expect(calls).toHaveLength(1);
  });

  test('env mapping: CAIRN_TOKEN -> authToken (empty string = unset); HOST -> host, default loopback', () => {
    const home = makeTestTempDir('cairn-token-env-');
    tmpDirs.push(home);
    vi.stubEnv(ENV_VARS.home, home);
    vi.stubEnv(ENV_VARS.token, TOKEN);
    vi.stubEnv('HOST', '0.0.0.0');
    expect(loadConfig().authToken).toBe(TOKEN);
    expect(loadConfig().host).toBe('0.0.0.0');
    vi.stubEnv(ENV_VARS.token, '');
    expect(loadConfig().authToken).toBeNull();
    vi.unstubAllEnvs();
    vi.stubEnv(ENV_VARS.home, home);
    expect(loadConfig().authToken).toBeNull();
    expect(loadConfig().host).toBe('127.0.0.1');
    vi.unstubAllEnvs();
  });
});

describe('device revocation guard (assertDeviceActive)', () => {
  test('fails closed when the context carries no device stream registry', async () => {
    const app = new Hono();
    let thrown: unknown;
    app.get('/probe', (c) => {
      try {
        assertDeviceActive(c);
      } catch (err) {
        thrown = err;
        throw err;
      }
      return c.body(null, 204);
    });
    const res = await app.request('/probe');
    expect(thrown).toBeInstanceOf(HttpError);
    expect(res.status).not.toBe(204);
  });
});
