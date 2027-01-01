import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation } from '@botiverse/oar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { doubaoRuntime } from '../src/harnesses/doubao-runtime.js';
import {
  DOUBAO_OVERVIEW_URL,
  DOUBAO_SUMMARY_URL,
  DOUBAO_WEB_LOGIN_URL,
  hasDoubaoSessionCookieHeader,
  parseDoubaoQuotaResponse,
  readDoubaoAccountUsage,
  resolveDoubaoWebSessionPath,
  sanitizeDoubaoCookieHeader,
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

  it('exposes Doubao web login URL and validates WKWebView session cookie headers', () => {
    expect(DOUBAO_WEB_LOGIN_URL).toBe('https://www.doubao.com/');
    expect(
      sanitizeDoubaoCookieHeader('  sessionid=fresh-session-val; sid_tt=fresh-sid-tt; empty=  '),
    ).toBe('sessionid=fresh-session-val; sid_tt=fresh-sid-tt');
    expect(hasDoubaoSessionCookieHeader('sid_guard=guard-1')).toBe(true);
    expect(hasDoubaoSessionCookieHeader('ttwid=only-anon')).toBe(false);
    expect(sanitizeDoubaoCookieHeader('sessionid=abc\r\nX-Injected: 1')).toBeNull();
  });
});
