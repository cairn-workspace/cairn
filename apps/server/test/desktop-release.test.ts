import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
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

  test('falls back cleanly with 200 and releases/latest URL when GitHub API is unreachable', async () => {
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
    expect(body.releaseUrl).toBe('https://github.com/xiechimon/cairn/releases/latest');
    expect(body.assets).toEqual([]);
  });

  test('tauri-mac-build workflow uploads DMG without wildcard parent directories so publish-release finds *.dmg', () => {
    const workflowPath = resolve(process.cwd(), '../../.github/workflows/tauri-mac-build.yml');
    const yaml = readFileSync(workflowPath, 'utf8');
    // A wildcard ancestor like `target/*/release/bundle/dmg/*.dmg` makes actions/upload-artifact
    // preserve `aarch64-apple-darwin/release/bundle/dmg/` inside the archive, breaking
    // `cd release-assets && sha256sum *.dmg` in publish-release.
    expect(yaml).not.toContain('target/*/release/bundle/dmg/*.dmg');
    expect(yaml).toContain('aarch64-apple-darwin');
    expect(yaml).toContain('x86_64-apple-darwin');
    expect(yaml).toContain('release-assets');
  });
});
