import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createDesktopReleaseReader,
  DESKTOP_RELEASE_ERROR_TTL_MS,
  DESKTOP_RELEASE_SUCCESS_TTL_MS,
} from '../src/services/machines/desktop-release.js';
import { bootServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s164c-desktop-release';
const disposables: Array<() => void> = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (disposables.length > 0) disposables.pop()?.();
});

describe('s164c: GET /api/release/desktop exposes latest desktop release metadata without 404', () => {
  test('returns parsed release metadata and DMG assets from GitHub releases API', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              tag_name: 'desktop-v0.1.1304',
              published_at: '2026-12-13T04:00:00Z',
              html_url: 'https://github.com/xiechimon/cairn/releases/tag/desktop-v0.1.1304',
              assets: [
                {
                  name: 'Cairn-0.1.1304-mac-arm64.dmg',
                  browser_download_url:
                    'https://github.com/xiechimon/cairn/releases/download/desktop-v0.1.1304/Cairn-0.1.1304-mac-arm64.dmg',
                  size: 42_000_000,
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const res = await s.app.request('/api/release/desktop', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      available: boolean;
      tag: string | null;
      version: string | null;
      releaseUrl: string;
      assets: Array<{ name: string; url: string }>;
    };
    expect(body.available).toBe(true);
    expect(body.tag).toBe('desktop-v0.1.1304');
    expect(body.version).toBe('0.1.1304');
    expect(body.assets).toHaveLength(1);
    expect(body.assets[0]?.name).toBe('Cairn-0.1.1304-mac-arm64.dmg');
  });

  test('reads the rolling desktop-preview release and takes its version from the title', async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(
          JSON.stringify({
            tag_name: 'desktop-preview',
            name: 'Cairn preview (0.1.8885)',
            published_at: '2026-12-20T10:27:32Z',
            html_url: 'https://github.com/xiechimon/cairn/releases/tag/desktop-preview',
            assets: [
              {
                name: 'Cairn_0.1.8885_x64_en-US.msi',
                browser_download_url:
                  'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.8885_x64_en-US.msi',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const res = await s.app.request('/api/release/desktop', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    const body = (await res.json()) as { available: boolean; version: string | null };
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/releases/tags/desktop-preview');
    expect(body).toMatchObject({ available: true, version: '0.1.8885' });
  });

  test('falls back cleanly with 200 and desktop-preview release page URL when GitHub API is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network offline');
      }),
    );
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const res = await s.app.request('/api/release/desktop', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      available: boolean;
      releaseUrl: string;
      assets: unknown[];
    };
    expect(body.available).toBe(false);
    expect(body.releaseUrl).toBe('https://github.com/xiechimon/cairn/releases/tag/desktop-preview');
    expect(body.assets).toEqual([]);
  });

  test('tauri-mac-build workflow uploads DMG without wildcard parent directories so publish-release finds *.dmg', () => {
    const workflowPath = resolve(
      import.meta.dirname,
      '../../../.github/workflows/tauri-mac-build.yml',
    );
    const yaml = readFileSync(workflowPath, 'utf8');
    expect(yaml).not.toContain('target/*/release/bundle/dmg/*.dmg');
    expect(yaml).toContain('aarch64-apple-darwin');
    expect(yaml).toContain('x86_64-apple-darwin');
    expect(yaml).toContain('release-assets');
  });

  test('caches GET /api/release/desktop across consecutive and concurrent calls', async () => {
    let fetchCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) await gate;
        return new Response(
          JSON.stringify({
            tag_name: 'desktop-v0.1.1400',
            published_at: '2026-12-15T00:00:00Z',
            html_url: 'https://github.com/xiechimon/cairn/releases/tag/desktop-v0.1.1400',
            assets: [
              {
                name: 'Cairn-0.1.1400-mac-arm64.dmg',
                browser_download_url: 'https://example.com/Cairn.dmg',
                size: 100,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const headers = { authorization: `Bearer ${OWNER_TOKEN}` };

    const p1 = s.app.request('/api/release/desktop', { headers });
    const p2 = s.app.request('/api/release/desktop', { headers });
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(((await r1.json()) as { version: string }).version).toBe('0.1.1400');
    expect(((await r2.json()) as { version: string }).version).toBe('0.1.1400');

    const r3 = await s.app.request('/api/release/desktop', { headers });
    expect(((await r3.json()) as { version: string }).version).toBe('0.1.1400');
    expect(fetchCalls).toBe(1);
  });

  test('createDesktopReleaseReader caches errors for 60s, successes for 5m, and keys by repo/apiBase', async () => {
    let clock = 1_000_000;
    let calls = 0;
    let fail = true;
    const reader = createDesktopReleaseReader({
      now: () => clock,
      fetchFn: (async () => {
        calls += 1;
        if (fail) {
          return new Response('rate limit', { status: 403 });
        }
        return new Response(
          JSON.stringify({
            tag_name: `desktop-v0.1.${calls}`,
            published_at: '2026-12-15T00:00:00Z',
            html_url: 'https://github.com/xiechimon/cairn/releases/tag/v1',
            assets: [
              {
                name: 'Cairn.dmg',
                browser_download_url: 'https://example.com/Cairn.dmg',
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const err1 = await reader({ CAIRN_DESKTOP_RELEASE_REPO: 'org/repo-a' });
    expect(err1.available).toBe(false);
    expect(calls).toBe(1);

    clock += DESKTOP_RELEASE_ERROR_TTL_MS - 1;
    const err2 = await reader({ CAIRN_DESKTOP_RELEASE_REPO: 'org/repo-a' });
    expect(err2.available).toBe(false);
    expect(calls).toBe(1);

    fail = false;
    clock += 1;
    const ok1 = await reader({ CAIRN_DESKTOP_RELEASE_REPO: 'org/repo-a' });
    expect(ok1.available).toBe(true);
    expect(ok1.version).toBe('0.1.2');
    expect(calls).toBe(2);

    const otherRepo = await reader({ CAIRN_DESKTOP_RELEASE_REPO: 'org/repo-b' });
    expect(otherRepo.available).toBe(true);
    expect(otherRepo.version).toBe('0.1.3');
    expect(calls).toBe(3);

    clock += DESKTOP_RELEASE_SUCCESS_TTL_MS - 1;
    expect((await reader({ CAIRN_DESKTOP_RELEASE_REPO: 'org/repo-a' })).version).toBe('0.1.2');
    expect(calls).toBe(3);

    clock += 1;
    expect((await reader({ CAIRN_DESKTOP_RELEASE_REPO: 'org/repo-a' })).version).toBe('0.1.4');
    expect(calls).toBe(4);
  });

  test('createDesktopReleaseReader prevents superseded mid-flight fetch from overwriting newer warm cache after globalThis.fetch swap', async () => {
    const clock = 1_000_000;
    const reader = createDesktopReleaseReader({ now: () => clock });

    let slowCalls = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowFetch = (async () => {
      slowCalls += 1;
      if (slowCalls === 1) await slowGate;
      return new Response(
        JSON.stringify({
          tag_name: `desktop-v0.0.${slowCalls}`,
          published_at: '2026-12-01T00:00:00Z',
          html_url: 'https://github.com/xiechimon/cairn/releases/tag/desktop-v0.0.1',
          assets: [
            {
              name: 'Cairn-stale.dmg',
              browser_download_url: 'https://example.com/Cairn-stale.dmg',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    let fastCalls = 0;
    const fastFetch = (async () => {
      fastCalls += 1;
      return new Response(
        JSON.stringify({
          tag_name: 'desktop-v2.9.9',
          published_at: '2026-12-16T00:00:00Z',
          html_url: 'https://github.com/xiechimon/cairn/releases/tag/desktop-v2.9.9',
          assets: [
            {
              name: 'Cairn-2.9.9.dmg',
              browser_download_url: 'https://example.com/Cairn-2.9.9.dmg',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    vi.stubGlobal('fetch', slowFetch);
    const pSlow = reader({});
    await expect.poll(() => slowCalls).toBe(1);

    vi.stubGlobal('fetch', fastFetch);
    const fast1 = await reader({});
    expect(fast1.available).toBe(true);
    expect(fast1.version).toBe('2.9.9');
    expect(fastCalls).toBe(1);

    releaseSlow();
    const slow1 = await pSlow;
    expect(slow1.version).toBe('0.0.1');

    const fast2 = await reader({});
    expect(fast2.available).toBe(true);
    expect(fast2.version).toBe('2.9.9');
    expect(fastCalls).toBe(1);

    const errReader = createDesktopReleaseReader({ now: () => clock });
    let slowErrCalls = 0;
    let releaseSlowErr!: () => void;
    const slowErrGate = new Promise<void>((resolve) => {
      releaseSlowErr = resolve;
    });
    const slowErrFetch = (async () => {
      slowErrCalls += 1;
      await slowErrGate;
      throw new Error('late slow error');
    }) as typeof fetch;

    let fastErrCaseCalls = 0;
    const fastErrCaseFetch = (async () => {
      fastErrCaseCalls += 1;
      return new Response(
        JSON.stringify({
          tag_name: 'desktop-v3.0.0',
          published_at: '2026-12-16T00:00:00Z',
          html_url: 'https://github.com/xiechimon/cairn/releases/tag/desktop-v3.0.0',
          assets: [
            {
              name: 'Cairn-3.0.0.dmg',
              browser_download_url: 'https://example.com/Cairn-3.0.0.dmg',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    vi.stubGlobal('fetch', slowErrFetch);
    const pSlowErr = errReader({});
    await expect.poll(() => slowErrCalls).toBe(1);

    vi.stubGlobal('fetch', fastErrCaseFetch);
    const fastOk1 = await errReader({});
    expect(fastOk1.version).toBe('3.0.0');
    expect(fastErrCaseCalls).toBe(1);

    releaseSlowErr();
    const slowErrRes = await pSlowErr;
    expect(slowErrRes.available).toBe(false);

    const fastOk2 = await errReader({});
    expect(fastOk2.available).toBe(true);
    expect(fastOk2.version).toBe('3.0.0');
    expect(fastErrCaseCalls).toBe(1);
  });
});
