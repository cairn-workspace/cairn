import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AvailableInstallation } from '@botiverse/oar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { doubaoRuntime } from '../src/harnesses/doubao-runtime.js';
import {
  DOUBAO_OVERVIEW_URL,
  DOUBAO_QR_CHECK_URL,
  DOUBAO_QR_GET_URL,
  DOUBAO_SUMMARY_URL,
  parseDoubaoQuotaResponse,
  readDoubaoAccountUsage,
  readDoubaoWebSession,
  resolveDoubaoWebSessionPath,
  startDoubaoWebQrLogin,
  writeDoubaoWebSession,
} from '../src/usage/doubao-usage.js';

const FAKE_INST: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/doubao',
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-usage-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('doubao multi-pool usage and web QR auth (#6383)', () => {
  it('registers accountUsage on doubaoRuntime', () => {
    expect(typeof doubaoRuntime.accountUsage).toBe('function');
  });

  it('parses primary, incentive, enterprise, and overview booster pools without fabricating absolute credits', () => {
    const summaryData = {
      window_limit_section: {
        window_limit_groups: [
          {
            group_key: 'monthly_quota',
            title: '小豆体验套餐',
            used_percent: 100,
            end_time: 1_798_761_600,
          },
        ],
      },
      incentive_quota_section: {
        window_limit_groups: [
          {
            group_key: 'doubao_activity_reward_quota',
            title: '活动赠送额度',
            entitlement_count: 2,
            used_percent: 25,
            end_time: 1_799_366_400,
          },
        ],
      },
      enterprise_window_limit_section: {
        window_limit_groups: [
          {
            group_key: 'enterprise_pool',
            title: '企业额度',
            used_percent: 60,
            end_time: 1_800_000_000_000,
          },
        ],
      },
    };
    const overviewData = {
      package_entitlement_groups: [
        { group_key: 'extra_pack_1', title: '加油包', used_percent: 10, end_time: 1_801_000_000 },
      ],
      quota_package_entitlement_groups: [
        {
          group_key: 'quota_booster_1',
          title: '额外额度包',
          used_percent: 0,
          end_time: 1_802_000_000,
        },
      ],
    };

    const snapshot = parseDoubaoQuotaResponse(summaryData, overviewData);
    expect(snapshot.kind).toBe('available');
    if (snapshot.kind !== 'available') return;

    expect(snapshot.plan).toBe('小豆体验套餐');
    expect(snapshot.rateLimited).toBe(false);
    expect(snapshot.credits).toBeUndefined();
    expect(snapshot.windows).toHaveLength(5);
    expect(snapshot.windows[0]).toMatchObject({
      id: 'monthly_quota',
      label: '小豆体验套餐',
      usedRatio: 1,
      resetsAt: new Date(1_798_761_600 * 1000).toISOString(),
    });
    expect(snapshot.windows[1]).toMatchObject({
      id: 'doubao_activity_reward_quota',
      label: '活动赠送额度 (×2)',
      usedRatio: 0.25,
      resetsAt: new Date(1_799_366_400 * 1000).toISOString(),
    });
    expect(snapshot.windows[2]).toMatchObject({
      id: 'enterprise_pool',
      label: '企业额度',
      usedRatio: 0.6,
      resetsAt: new Date(1_800_000_000_000).toISOString(),
    });
    expect(snapshot.windows[3]).toMatchObject({
      id: 'extra_pack_1',
      label: '加油包',
      usedRatio: 0.1,
    });
    expect(snapshot.windows[4]).toMatchObject({
      id: 'quota_booster_1',
      label: '额外额度包',
      usedRatio: 0,
    });
  });

  it('marks rateLimited true only when every active pool is at 100%', () => {
    const allFull = parseDoubaoQuotaResponse(
      {
        window_limit_section: {
          window_limit_groups: [
            { group_key: 'monthly_quota', used_percent: 100, end_time: 1_798_761_600 },
          ],
        },
        incentive_quota_section: {
          window_limit_groups: [
            { group_key: 'reward', used_percent: 100, end_time: 1_799_000_000 },
          ],
        },
      },
      null,
    );
    expect(allFull.kind).toBe('available');
    if (allFull.kind === 'available') expect(allFull.rateLimited).toBe(true);

    const oneAvailable = parseDoubaoQuotaResponse(
      {
        window_limit_section: {
          window_limit_groups: [
            { group_key: 'monthly_quota', used_percent: 100, end_time: 1_798_761_600 },
          ],
        },
        incentive_quota_section: {
          window_limit_groups: [{ group_key: 'reward', used_percent: 40, end_time: 1_799_000_000 }],
        },
      },
      null,
    );
    expect(oneAvailable.kind).toBe('available');
    if (oneAvailable.kind === 'available') expect(oneAvailable.rateLimited).toBe(false);
  });

  it('returns reauth_required when no web session is saved', async () => {
    const dir = makeTempDir();
    const result = await readDoubaoAccountUsage(FAKE_INST, { env: { CAIRN_HOME: dir } });
    expect(result).toEqual({ kind: 'reauth_required', reason: 'credentials_missing' });
  });

  it('fetches summary and overview with stored cookie and returns reauth_required when cookie expires', async () => {
    const dir = makeTempDir();
    const sessionPath = resolveDoubaoWebSessionPath({ CAIRN_HOME: dir });
    writeDoubaoWebSession(
      { cookie: 'sessionid=test-cookie', updatedAt: '2026-12-25T00:00:00.000Z' },
      sessionPath,
    );

    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === DOUBAO_SUMMARY_URL) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              window_limit_section: {
                window_limit_groups: [
                  {
                    group_key: 'monthly_quota',
                    title: '小豆体验套餐',
                    used_percent: 35,
                    end_time: 1_798_761_600,
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === DOUBAO_OVERVIEW_URL) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              quota_package_entitlement_groups: [
                { group_key: 'boost', title: '加油包', used_percent: 12, end_time: 1_799_000_000 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const ok = await readDoubaoAccountUsage(
      FAKE_INST,
      { env: { CAIRN_HOME: dir } },
      { fetchImpl: fetchMock },
    );
    expect(ok.kind).toBe('available');
    if (ok.kind === 'available') {
      expect(ok.windows).toHaveLength(2);
      expect(ok.rateLimited).toBe(false);
    }

    const expiredFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ code: 10001, msg: 'login expired' }), { status: 401 }),
    );
    const expired = await readDoubaoAccountUsage(
      FAKE_INST,
      { env: { CAIRN_HOME: dir } },
      { fetchImpl: expiredFetch },
    );
    expect(expired).toEqual({ kind: 'reauth_required', reason: 'credentials_rejected' });
  });

  it('completes isolated web QR login and persists cookie under ~/.cairn/accounts/doubao/', async () => {
    const dir = makeTempDir();
    const scanned: string[] = [];
    let pollCount = 0;

    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        return new Response(
          JSON.stringify({
            error_code: 0,
            data: {
              token: 'qr-tok-123',
              qrcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
              expire_time: 1_800_000_000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        pollCount += 1;
        if (pollCount === 1)
          return new Response(JSON.stringify({ data: { status: 'new' } }), { status: 200 });
        if (pollCount === 2)
          return new Response(JSON.stringify({ data: { status: 'scanned' } }), { status: 200 });
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', 'sessionid=fresh-session-val; Path=/; HttpOnly; Secure');
        headers.append('set-cookie', 'sid_tt=fresh-sid-tt; Path=/; HttpOnly');
        return new Response(JSON.stringify({ data: { status: 'confirmed' } }), {
          status: 200,
          headers,
        });
      }
      return new Response('unexpected', { status: 404 });
    });

    const result = await startDoubaoWebQrLogin(
      {
        env: { CAIRN_HOME: dir },
        onScan: (png) => scanned.push(png),
        pollIntervalMs: 1,
        timeoutMs: 5_000,
      },
      { fetchImpl: fetchMock },
    );

    expect(result.kind).toBe('logged_in');
    expect(scanned).toEqual(['iVBORw0KGgoAAAANSUhEUg==']);
    const expectedPath = resolveDoubaoWebSessionPath({ CAIRN_HOME: dir });
    expect(expectedPath).toBe(join(dir, 'accounts', 'doubao', 'web-session.json'));
    const saved = readDoubaoWebSession(expectedPath);
    expect(saved?.cookie).toContain('sessionid=fresh-session-val');
    expect(saved?.cookie).toContain('sid_tt=fresh-sid-tt');
    if (process.platform !== 'win32') {
      expect(statSync(expectedPath).mode & 0o777).toBe(0o600);
    }
  });

  it('sends official aid/next params and browser headers so Doubao returns QR token', async () => {
    const dir = makeTempDir();
    let sawGetUrl = '';
    let sawGetHeaders: Headers | undefined;
    let sawCheckHeaders: Headers | undefined;
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(
        input instanceof Request
          ? input.headers
          : new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]),
      );
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        sawGetUrl = url;
        sawGetHeaders = headers;
        return new Response(
          JSON.stringify({
            data: {
              error_code: 0,
              token: 'tok-real-1',
              qrcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
              expire_time: Math.floor(Date.now() / 1000) + 120,
            },
          }),
          {
            status: 200,
            headers: { 'set-cookie': 'passport_csrf_token=csrf-abc; Domain=.doubao.com; Path=/' },
          },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        sawCheckHeaders = headers;
        const h = new Headers({ 'content-type': 'application/json' });
        h.append('set-cookie', 'sessionid=real-session-id; Domain=.doubao.com; Path=/; HttpOnly');
        return new Response(JSON.stringify({ data: { error_code: 0, status: 'confirmed' } }), {
          status: 200,
          headers: h,
        });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const res = await startDoubaoWebQrLogin(
      { env: { CAIRN_HOME: dir }, pollIntervalMs: 1, timeoutMs: 5_000 },
      { fetchImpl: fetchMock },
    );

    expect(res.kind).toBe('logged_in');
    const parsedUrl = new URL(sawGetUrl);
    expect(parsedUrl.searchParams.get('aid')).toBe('497858');
    expect(parsedUrl.searchParams.get('next')).toBe('https://www.doubao.com');
    expect(sawGetHeaders?.get('user-agent')).toContain('Mozilla/5.0');
    expect(sawGetHeaders?.get('referer')).toContain('doubao.com');
    expect(sawCheckHeaders?.get('cookie')).toContain('passport_csrf_token=csrf-abc');
    expect(sawCheckHeaders?.get('user-agent')).toContain('Mozilla/5.0');
    expect(
      readDoubaoWebSession(resolveDoubaoWebSessionPath({ CAIRN_HOME: dir }))?.cookie,
    ).toContain('sessionid=real-session-id');
  });

  it('refuses to persist csrf-only cookies as a confirmed session', async () => {
    const dir = makeTempDir();
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        return new Response(
          JSON.stringify({
            data: {
              error_code: 0,
              token: 'tok-csrf',
              qrcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
            },
          }),
          { status: 200, headers: { 'set-cookie': 'passport_csrf_token=only-csrf; Path=/' } },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        return new Response(JSON.stringify({ data: { status: 'confirmed' } }), { status: 200 });
      }
      return new Response('unexpected', { status: 404 });
    });
    const res = await startDoubaoWebQrLogin(
      { env: { CAIRN_HOME: dir }, pollIntervalMs: 1, timeoutMs: 5_000 },
      { fetchImpl: fetchMock },
    );
    expect(res.kind).toBe('failed');
    if (res.kind === 'failed') {
      expect(res.reason).toBe('request_failed');
      expect(res.detail).toContain('session cookies');
    }
    expect(readDoubaoWebSession(resolveDoubaoWebSessionPath({ CAIRN_HOME: dir }))).toBeNull();
  });

  it('follows doubao redirect_url to collect session cookie without leaking cookies off-domain', async () => {
    const dir = makeTempDir();
    const seenUrls: string[] = [];
    let sawRedirectCookie = '';
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      seenUrls.push(url);
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        return new Response(
          JSON.stringify({
            data: {
              error_code: 0,
              token: 'tok-redir',
              qrcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
            },
          }),
          { status: 200, headers: { 'set-cookie': 'passport_csrf_token=csrf-redir; Path=/' } },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        return new Response(
          JSON.stringify({
            data: {
              status: 'confirmed',
              redirect_url: 'https://www.doubao.com/passport/sso/cb?ticket=t1',
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://www.doubao.com/passport/sso/cb')) {
        sawRedirectCookie =
          new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get('cookie') ??
          '';
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://evil.example.com/steal',
            'set-cookie': 'sessionid=redirect-sid; Domain=.doubao.com; Path=/; HttpOnly',
          },
        });
      }
      return new Response('leaked', { status: 200 });
    });
    const res = await startDoubaoWebQrLogin(
      { env: { CAIRN_HOME: dir }, pollIntervalMs: 1, timeoutMs: 5_000 },
      { fetchImpl: fetchMock },
    );
    expect(res.kind).toBe('logged_in');
    expect(sawRedirectCookie).toContain('passport_csrf_token=csrf-redir');
    expect(seenUrls.map((u) => new URL(u).hostname)).not.toContain('evil.example.com');
    expect(
      readDoubaoWebSession(resolveDoubaoWebSessionPath({ CAIRN_HOME: dir }))?.cookie,
    ).toContain('sessionid=redirect-sid');
  });

  it('surfaces upstream error_code description such as 非法应用 in failure detail', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { error_code: 22, description: '非法应用', captcha: '' },
            message: 'error',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const res = await startDoubaoWebQrLogin(
      { pollIntervalMs: 1, timeoutMs: 5_000 },
      { fetchImpl: fetchMock },
    );
    expect(res.kind).toBe('failed');
    if (res.kind === 'failed') {
      expect(res.reason).toBe('request_failed');
      expect(res.detail).toContain('非法应用');
      expect(res.detail).toContain('22');
    }
  });

  it('writes sessions atomically via rename leaving no temp files and 0600 mode', () => {
    const dir = makeTempDir();
    const target = join(dir, 'nested', 'web-session.json');
    writeDoubaoWebSession(
      { cookie: 'cookie=first', updatedAt: '2026-01-01T00:00:00.000Z' },
      target,
    );
    writeDoubaoWebSession(
      { cookie: 'cookie=second', updatedAt: '2026-01-02T00:00:00.000Z' },
      target,
    );
    expect(readDoubaoWebSession(target)?.cookie).toBe('cookie=second');
    expect(readdirSync(dirname(target))).toEqual(['web-session.json']);
    if (process.platform !== 'win32') {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  it('emits human window name and inferred durationMs without losing group id', () => {
    const snap = parseDoubaoQuotaResponse(
      {
        window_limit_section: {
          window_limit_groups: [
            { group_key: 'k1', title: '5小时额度', used_percent: 20 },
            { group_key: 'k2', title: '每周额度', used_percent: 40 },
            { group_key: 'k3', title: '月度额度包', used_percent: 10 },
            { group_key: 'k4', title: '赠礼额度', used_percent: 5 },
          ],
        },
      },
      null,
    );
    expect(snap.kind).toBe('available');
    if (snap.kind !== 'available') return;
    expect(
      snap.windows.map((w) => ({ id: w.id, label: w.label, durationMs: w.durationMs })),
    ).toEqual([
      { id: 'k1', label: '5小时额度', durationMs: 18_000_000 },
      { id: 'k2', label: '每周额度', durationMs: 604_800_000 },
      { id: 'k3', label: '月度额度包', durationMs: 2_592_000_000 },
      { id: 'k4', label: '赠礼额度', durationMs: undefined },
    ]);
  });

  it('throws HTTP 429 error with Retry-After headers without calling overview when summary is rate-limited', async () => {
    const dir = makeTempDir();
    const sessionPath = resolveDoubaoWebSessionPath({ CAIRN_HOME: dir });
    writeDoubaoWebSession(
      { cookie: 'sessionid=rl-sess', updatedAt: '2026-12-25T00:00:00.000Z' },
      sessionPath,
    );
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return new Response(JSON.stringify({ code: 429, msg: 'too many requests' }), {
        status: 429,
        headers: { 'retry-after': '480' },
      });
    });

    let caught: unknown;
    try {
      await readDoubaoAccountUsage(
        FAKE_INST,
        { env: { CAIRN_HOME: dir } },
        { fetchImpl: fetchMock },
      );
    } catch (error) {
      caught = error;
    }

    expect(urls).toEqual([DOUBAO_SUMMARY_URL]);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { status?: number }).status).toBe(429);
    expect((caught as { headers?: Headers }).headers?.get('retry-after')).toBe('480');
  });

  it('rethrows transient network errors instead of returning unsupported', async () => {
    const dir = makeTempDir();
    const sessionPath = resolveDoubaoWebSessionPath({ CAIRN_HOME: dir });
    writeDoubaoWebSession(
      { cookie: 'sessionid=net-sess', updatedAt: '2026-12-25T00:00:00.000Z' },
      sessionPath,
    );
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch failed: ECONNRESET');
    });

    await expect(
      readDoubaoAccountUsage(FAKE_INST, { env: { CAIRN_HOME: dir } }, { fetchImpl: fetchMock }),
    ).rejects.toThrow('ECONNRESET');
  });
  it('throws transient HTTP 5xx error instead of returning unsupported when summary and overview fail with 5xx', async () => {
    const dir = makeTempDir();
    const sessionPath = resolveDoubaoWebSessionPath({ CAIRN_HOME: dir });
    writeDoubaoWebSession(
      { cookie: 'sessionid=s503', updatedAt: '2026-12-25T00:00:00.000Z' },
      sessionPath,
    );
    const fetchMock = vi.fn(async () => new Response('service unavailable', { status: 503 }));

    let caught: unknown;
    try {
      await readDoubaoAccountUsage(
        FAKE_INST,
        { env: { CAIRN_HOME: dir } },
        { fetchImpl: fetchMock },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as { status?: number }).status).toBe(503);
  });

  it('throws transient HTTP 5xx error when summary fails with 502 and overview returns empty data', async () => {
    const dir = makeTempDir();
    const sessionPath = resolveDoubaoWebSessionPath({ CAIRN_HOME: dir });
    writeDoubaoWebSession(
      { cookie: 'sessionid=s502', updatedAt: '2026-12-25T00:00:00.000Z' },
      sessionPath,
    );
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(DOUBAO_SUMMARY_URL)) {
        return new Response('bad gateway', { status: 502 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    let caught: unknown;
    try {
      await readDoubaoAccountUsage(
        FAKE_INST,
        { env: { CAIRN_HOME: dir } },
        { fetchImpl: fetchMock },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as { status?: number }).status).toBe(502);
  });

  it('still returns available windows from overview when summary returns 503', async () => {
    const dir = makeTempDir();
    const sessionPath = resolveDoubaoWebSessionPath({ CAIRN_HOME: dir });
    writeDoubaoWebSession(
      { cookie: 'sessionid=spartial', updatedAt: '2026-12-25T00:00:00.000Z' },
      sessionPath,
    );
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(DOUBAO_SUMMARY_URL)) {
        return new Response('service unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            package_entitlement_groups: [
              {
                group_key: 'pkg_1',
                title: 'Monthly Package',
                used_percent: 40,
                end_time: Math.floor((Date.now() + 86_400_000) / 1000),
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const snap = await readDoubaoAccountUsage(
      FAKE_INST,
      { env: { CAIRN_HOME: dir } },
      { fetchImpl: fetchMock },
    );
    expect(snap.kind).toBe('available');
  });
});
