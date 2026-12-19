import {
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  matchesIfNoneMatch,
  registerStaticSpa,
  selectStaticEncoding,
} from '../src/lib/static-spa.js';
import { archiveSkill } from '../src/services/integrations/skill-lifecycle.js';
import { AcpRegistryService, getAcpRegistryService } from '../src/services/oar/acp-registry.js';
import { bootServer, req, type TestServer } from './helpers.js';

const WEAK_SHA256_ETAG_RE = /^W\/"[0-9a-f]{32}"$/;
const WEAK_SHA1_ETAG_RE = /^W\/"[0-9a-f]{40}"$/;
const VARY_PARTS = ['accept-encoding', 'cookie', 'authorization'];

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createSpaFixture() {
  const outerDir = makeTestTempDir('cairn-m2c-spa-outer-');
  cleanups.push(() => rmSync(outerDir, { recursive: true, force: true }));
  const webDir = join(outerDir, 'dist');
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  mkdirSync(join(webDir, 'data', 'composio'), { recursive: true });
  mkdirSync(join(webDir, 'fonts'), { recursive: true });
  writeFileSync(join(webDir, 'index.html'), `<!doctype html><title>spa</title>${' '.repeat(1400)}`);
  writeFileSync(
    join(webDir, 'assets', 'app-abc.js'),
    `console.log(${JSON.stringify('asset-payload-'.repeat(200))});`,
  );
  writeFileSync(
    join(webDir, 'data', 'composio', 'toolkits.json'),
    JSON.stringify({ items: Array.from({ length: 80 }, (_, idx) => ({ slug: `tool-${idx}` })) }),
  );
  writeFileSync(
    join(webDir, 'logo.svg'),
    `<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="1" height="1"/>'.repeat(60)}</svg>`,
  );
  writeFileSync(join(webDir, 'fonts', 'mono.woff2'), Buffer.alloc(4096, 7));
  writeFileSync(join(webDir, 'manifest.webmanifest'), '{"name":"cairn"}');
  writeFileSync(join(webDir, 'tiny.js'), 'export const x = 1;');
  writeFileSync(join(webDir, 'photo.png'), Buffer.alloc(4096, 3));
  writeFileSync(join(webDir, 'pic.jpg'), Buffer.alloc(4096, 4));
  writeFileSync(join(webDir, 'img.webp'), Buffer.alloc(4096, 5));
  writeFileSync(join(webDir, 'favicon.ico'), Buffer.alloc(4096, 6));
  writeFileSync(join(webDir, 'engine.wasm'), Buffer.alloc(4096, 8));
  writeFileSync(join(webDir, 'weird.toString'), 'plain-bytes');
  writeFileSync(join(outerDir, 'secret.txt'), 'outside-secret');
  mkdirSync(join(outerDir, 'outside-dir'), { recursive: true });
  writeFileSync(join(outerDir, 'outside-dir', 'index.html'), 'outside-dir-secret');
  return { outerDir, webDir };
}

describe('F12 static SPA serving: ETag/304, Brotli/Gzip, LRU cache, HEAD, security & zero sync FS', () => {
  test('pure negotiation and weak If-None-Match helpers honor RFC 9110 rules', () => {
    expect(selectStaticEncoding('gzip, deflate, br')).toBe('br');
    expect(selectStaticEncoding('br;q=0, gzip')).toBe('gzip');
    expect(selectStaticEncoding('gzip;q=1, br;q=0.5')).toBe('gzip');
    expect(selectStaticEncoding('br;q=0, *;q=1')).toBe('gzip');
    expect(selectStaticEncoding('br;q=0, gzip;q=0')).toBeNull();
    expect(selectStaticEncoding(undefined)).toBeNull();

    const tag = 'W/"0123456789abcdef0123456789abcdef"';
    expect(matchesIfNoneMatch(tag, tag)).toBe(true);
    expect(matchesIfNoneMatch('"0123456789abcdef0123456789abcdef"', tag)).toBe(true);
    expect(matchesIfNoneMatch('"other", W/"0123456789abcdef0123456789abcdef"', tag)).toBe(true);
    expect(matchesIfNoneMatch('*', tag)).toBe(true);
    expect(matchesIfNoneMatch('w/"0123456789abcdef0123456789abcdef"', tag)).toBe(false);
    expect(matchesIfNoneMatch('"deadbeef"', tag)).toBe(false);
  });

  test('serves weak ETag and 304 Not Modified on index.html, SPA routes, unhashed and hashed assets before compression', async () => {
    const { webDir } = createSpaFixture();
    const reads: string[] = [];
    const compressions: Array<{ file: string; encoding: string }> = [];
    const app = new Hono();
    registerStaticSpa(app, webDir, {
      racilyCleanMs: 0,
      onReadFile: (file) => reads.push(file),
      onCompress: (file, encoding) => compressions.push({ file, encoding }),
    });

    const cases: Array<{ path: string; cacheControl: string; compressible: boolean }> = [
      { path: '/', cacheControl: 'no-cache', compressible: true },
      { path: '/app/settings/routing', cacheControl: 'no-cache', compressible: true },
      {
        path: '/data/composio/toolkits.json',
        cacheControl: 'public, max-age=3600',
        compressible: true,
      },
      { path: '/logo.svg', cacheControl: 'public, max-age=3600', compressible: true },
      { path: '/fonts/mono.woff2', cacheControl: 'public, max-age=3600', compressible: false },
      {
        path: '/assets/app-abc.js',
        cacheControl: 'public, max-age=31536000, immutable',
        compressible: true,
      },
    ];

    for (const item of cases) {
      const first = await app.request(item.path);
      expect(first.status, item.path).toBe(200);
      const etag = first.headers.get('etag') ?? '';
      expect(etag, item.path).toMatch(WEAK_SHA256_ETAG_RE);
      expect(first.headers.get('cache-control'), item.path).toBe(item.cacheControl);
      if (item.compressible) {
        expect(first.headers.get('vary'), item.path).toBe('Accept-Encoding');
      } else {
        expect(first.headers.get('vary'), item.path).toBeNull();
      }
      await first.arrayBuffer();

      const beforeCompressCount = compressions.length;
      const hit = await app.request(item.path, {
        headers: { 'if-none-match': etag, 'accept-encoding': 'gzip, deflate, br' },
      });
      expect(hit.status, `${item.path} 304`).toBe(304);
      expect(hit.headers.get('etag'), `${item.path} 304 etag`).toBe(etag);
      expect(hit.headers.get('cache-control'), `${item.path} 304 cc`).toBe(item.cacheControl);
      expect(hit.headers.get('content-encoding'), `${item.path} 304 ce`).toBeNull();
      expect(hit.headers.get('content-length'), `${item.path} 304 cl`).toBeNull();
      expect(await hit.text()).toBe('');
      expect(compressions.length).toBe(beforeCompressCount);

      const strongHit = await app.request(item.path, {
        headers: { 'if-none-match': etag.slice(2) },
      });
      expect(strongHit.status, `${item.path} strong match`).toBe(304);

      const listHit = await app.request(item.path, {
        headers: { 'if-none-match': `"0000", ${etag}` },
      });
      expect(listHit.status, `${item.path} list match`).toBe(304);

      const starHit = await app.request(item.path, {
        headers: { 'if-none-match': '*' },
      });
      expect(starHit.status, `${item.path} star match`).toBe(304);

      const miss = await app.request(item.path, {
        headers: { 'if-none-match': '"bogus"' },
      });
      expect(miss.status, `${item.path} bogus miss`).toBe(200);
      await miss.arrayBuffer();
    }

    expect(reads.filter((p) => p.endsWith('index.html'))).toHaveLength(1);
    expect(reads.filter((p) => p.endsWith('app-abc.js'))).toHaveLength(1);
  });

  test('negotiates Brotli and Gzip lazily with caching, skips precompressed/small assets, and avoids double compression', async () => {
    const { webDir } = createSpaFixture();
    const compressions: Array<{ file: string; encoding: string }> = [];
    const app = new Hono();
    registerStaticSpa(app, webDir, {
      racilyCleanMs: 0,
      onCompress: (file, encoding) => compressions.push({ file, encoding }),
    });

    const rawSource = readFileSync(join(webDir, 'assets', 'app-abc.js'), 'utf8');

    const br1 = await app.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });
    expect(br1.status).toBe(200);
    expect(br1.headers.get('content-encoding')).toBe('br');
    expect(br1.headers.get('vary')).toContain('Accept-Encoding');
    const brBytes1 = Buffer.from(await br1.arrayBuffer());
    expect(brBytes1.byteLength).toBeLessThan(Buffer.byteLength(rawSource));
    expect(brotliDecompressSync(brBytes1).toString('utf8')).toBe(rawSource);

    const br2 = await app.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(br2.status).toBe(200);
    expect(br2.headers.get('content-encoding')).toBe('br');
    expect(brotliDecompressSync(Buffer.from(await br2.arrayBuffer())).toString('utf8')).toBe(
      rawSource,
    );
    expect(compressions.filter((c) => c.encoding === 'br')).toHaveLength(1);

    const gz1 = await app.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'br;q=0, gzip' },
    });
    expect(gz1.status).toBe(200);
    expect(gz1.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await gz1.arrayBuffer())).toString('utf8')).toBe(rawSource);

    const gzPrefer = await app.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'gzip;q=1, br;q=0.5' },
    });
    expect(gzPrefer.headers.get('content-encoding')).toBe('gzip');
    await gzPrefer.arrayBuffer();

    const wildcardGz = await app.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'br;q=0, *;q=1' },
    });
    expect(wildcardGz.headers.get('content-encoding')).toBe('gzip');
    await wildcardGz.arrayBuffer();
    expect(compressions.filter((c) => c.encoding === 'gzip')).toHaveLength(1);

    const identity = await app.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'br;q=0, gzip;q=0' },
    });
    expect(identity.headers.get('content-encoding')).toBeNull();
    expect(await identity.text()).toBe(rawSource);

    for (const uncompressedPath of [
      '/fonts/mono.woff2',
      '/photo.png',
      '/pic.jpg',
      '/img.webp',
      '/favicon.ico',
      '/engine.wasm',
      '/tiny.js',
    ]) {
      const res = await app.request(uncompressedPath, {
        headers: { 'accept-encoding': 'gzip, deflate, br' },
      });
      expect(res.status, uncompressedPath).toBe(200);
      expect(res.headers.get('content-encoding'), uncompressedPath).toBeNull();
      expect(res.headers.get('vary'), uncompressedPath).toBeNull();
      await res.arrayBuffer();
    }

    const wrappedApp = new Hono();
    wrappedApp.use('/*', compress());
    registerStaticSpa(wrappedApp, webDir, { racilyCleanMs: 0 });
    const wrappedBr = await wrappedApp.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });
    expect(wrappedBr.headers.get('content-encoding')).toBe('br');
    expect(brotliDecompressSync(Buffer.from(await wrappedBr.arrayBuffer())).toString('utf8')).toBe(
      rawSource,
    );
    const wrappedGz = await wrappedApp.request('/assets/app-abc.js', {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(wrappedGz.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await wrappedGz.arrayBuffer())).toString('utf8')).toBe(rawSource);
  });

  test('enforces LRU entry/byte caps, large-file bypass, racy same-size overwrite, and deletion eviction', async () => {
    const { webDir } = createSpaFixture();
    writeFileSync(join(webDir, 'a.txt'), 'a'.repeat(1500));
    writeFileSync(join(webDir, 'b.txt'), 'b'.repeat(1500));
    writeFileSync(join(webDir, 'c.txt'), 'c'.repeat(1500));
    writeFileSync(join(webDir, 'huge.txt'), 'h'.repeat(5000));

    const reads: string[] = [];
    const boundedApp = new Hono();
    registerStaticSpa(boundedApp, webDir, {
      racilyCleanMs: 0,
      maxEntries: 2,
      maxCacheFileBytes: 4000,
      maxCacheBytes: 3200,
      onReadFile: (p) => reads.push(p),
    });

    await (await boundedApp.request('/a.txt')).text();
    await (await boundedApp.request('/b.txt')).text();
    await (await boundedApp.request('/a.txt')).text();
    expect(reads.filter((p) => p.endsWith('a.txt'))).toHaveLength(1);

    await (await boundedApp.request('/c.txt')).text();
    await (await boundedApp.request('/b.txt')).text();
    expect(reads.filter((p) => p.endsWith('b.txt'))).toHaveLength(2);

    const huge1 = await boundedApp.request('/huge.txt');
    expect(huge1.status).toBe(200);
    expect(huge1.headers.get('etag')).toMatch(WEAK_SHA256_ETAG_RE);
    await huge1.text();
    await (await boundedApp.request('/huge.txt')).text();
    expect(reads.filter((p) => p.endsWith('huge.txt'))).toHaveLength(2);

    const livePath = join(webDir, 'live.txt');
    writeFileSync(livePath, 'version-1');
    const liveApp = new Hono();
    registerStaticSpa(liveApp, webDir);

    const firstLive = await liveApp.request('/live.txt');
    const firstTag = firstLive.headers.get('etag');
    expect(await firstLive.text()).toBe('version-1');

    writeFileSync(livePath, 'version-2');
    const secondLive = await liveApp.request('/live.txt', {
      headers: { 'if-none-match': firstTag ?? '' },
    });
    expect(secondLive.status).toBe(200);
    expect(secondLive.headers.get('etag')).not.toBe(firstTag);
    expect(await secondLive.text()).toBe('version-2');

    const removableAsset = join(webDir, 'assets', 'temp-123.js');
    writeFileSync(removableAsset, 'console.log("temp")');
    expect((await liveApp.request('/assets/temp-123.js')).status).toBe(200);
    unlinkSync(removableAsset);
    expect((await liveApp.request('/assets/temp-123.js')).status).toBe(404);
  });

  test('handles HEAD, path traversal, null byte, malformed URI, symlink escape, repointed hardlink, assets traversal, and prototype MIME safety', async () => {
    const { outerDir, webDir } = createSpaFixture();
    symlinkSync(join(outerDir, 'secret.txt'), join(webDir, 'escape-file.txt'));
    symlinkSync(join(outerDir, 'outside-dir'), join(webDir, 'escape-dir'));

    const insideTarget = join(webDir, 'real-data.txt');
    writeFileSync(insideTarget, 'safe-inside-data');
    const outsideHardlink = join(outerDir, 'hardlinked-outside.txt');
    linkSync(insideTarget, outsideHardlink);
    const repointLink = join(webDir, 'repoint.txt');
    symlinkSync(insideTarget, repointLink);

    const app = new Hono();
    registerStaticSpa(app, webDir, { racilyCleanMs: 0 });

    const head200 = await app.request('/assets/app-abc.js', {
      method: 'HEAD',
      headers: { 'accept-encoding': 'br' },
    });
    expect(head200.status).toBe(200);
    expect(await head200.text()).toBe('');
    const assetEtag = head200.headers.get('etag') ?? '';
    expect(assetEtag).toMatch(WEAK_SHA256_ETAG_RE);
    expect(head200.headers.get('content-encoding')).toBe('br');
    expect(Number(head200.headers.get('content-length'))).toBeGreaterThan(0);

    const head304 = await app.request('/assets/app-abc.js', {
      method: 'HEAD',
      headers: { 'if-none-match': assetEtag },
    });
    expect(head304.status).toBe(304);
    expect(await head304.text()).toBe('');

    expect((await app.request('/%2e%2e%2fsecret.txt')).status).toBe(404);
    expect((await app.request('/index.html%00.js')).status).toBe(404);
    expect((await app.request('/%E0%A4%A')).status).toBe(404);
    expect((await app.request('/api/nope')).status).toBe(404);
    expect((await app.request('/_mp/nope')).status).toBe(404);
    expect((await app.request('/escape-file.txt')).status).toBe(404);
    expect((await app.request('/escape-dir')).status).toBe(404);
    expect((await app.request('/escape-dir/index.html')).status).toBe(404);

    const repointBefore = await app.request('/repoint.txt');
    expect(repointBefore.status).toBe(200);
    expect(await repointBefore.text()).toBe('safe-inside-data');
    unlinkSync(repointLink);
    symlinkSync(outsideHardlink, repointLink);
    const repointAfter = await app.request('/repoint.txt');
    expect(repointAfter.status).toBe(404);

    const normalizedManifest = await app.request('/assets/../manifest.webmanifest');
    expect(normalizedManifest.status).toBe(200);
    expect(normalizedManifest.headers.get('cache-control')).toBe('public, max-age=3600');

    const protoSafe = await app.request('/weird.toString');
    expect(protoSafe.status).toBe(200);
    expect(protoSafe.headers.get('content-type')).toBe('application/octet-stream');
  });

  test('closes escaped symlink dir existence oracle, rejects dangling subdir index.html, raw TCP path traversal, and double-slash API prefixes', async () => {
    const { outerDir, webDir } = createSpaFixture();
    writeFileSync(join(outerDir, 'outside-dir', 'secret.txt'), 'outside-dir-secret-file');
    symlinkSync(join(outerDir, 'outside-dir'), join(webDir, 'escaped-dir'));
    symlinkSync(join(outerDir, 'nonexistent-outside-dir'), join(webDir, 'dangling-dir'));

    const realDirDanglingIdx = join(webDir, 'real-dir-dangling-idx');
    mkdirSync(realDirDanglingIdx, { recursive: true });
    symlinkSync(join(outerDir, 'missing-index.html'), join(realDirDanglingIdx, 'index.html'));

    const realDirPlain = join(webDir, 'real-dir-plain');
    mkdirSync(realDirPlain, { recursive: true });

    const app = new Hono();
    registerStaticSpa(app, webDir, { racilyCleanMs: 0 });

    expect((await app.request('/escaped-dir/secret.txt')).status).toBe(404);
    expect((await app.request('/escaped-dir/does-not-exist.txt')).status).toBe(404);
    expect((await app.request('/escaped-dir/deep/nested/missing.txt')).status).toBe(404);
    expect((await app.request('/dangling-dir/anything.txt')).status).toBe(404);
    expect((await app.request('/real-dir-dangling-idx')).status).toBe(404);
    expect((await app.request('/real-dir-dangling-idx/index.html')).status).toBe(404);
    expect((await app.request('/real-dir-plain')).status).toBe(200);

    expect((await app.request('http://localhost//api/secret')).status).toBe(404);
    expect((await app.request('http://localhost//_mp/foo')).status).toBe(404);
    expect((await app.request('/assets/%2e%2e/api/foo')).status).toBe(404);
    expect((await app.request('/assets/..%2fapi/foo')).status).toBe(404);
    expect((await app.request('/assets/%2e%2e/_mp/foo')).status).toBe(404);
    expect((await app.request('/assets/..%2f_mp/foo')).status).toBe(404);

    for (const rawPath of [
      '/%2e%2e/secret.txt',
      '/assets/../../secret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      '//api/secret',
      '//_mp/foo',
      '/assets/%2e%2e/api/foo',
    ]) {
      const envRes = await app.request('http://localhost/secret.txt', undefined, {
        incoming: { url: rawPath },
      });
      expect(envRes.status, `env.incoming.url ${rawPath}`).toBe(404);
    }

    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    cleanups.push(() => {
      server.close();
    });
    await new Promise<void>((done) => {
      if (server.listening) {
        done();
        return;
      }
      server.once('listening', () => done());
    });
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      throw new Error('expected TCP port address');
    }
    const port = addr.port;

    const sendRawGet = (rawTarget: string): Promise<{ status: number; rawHeaders: string }> =>
      new Promise((resolveReq, rejectReq) => {
        const chunks: Buffer[] = [];
        const socket = createConnection({ host: '127.0.0.1', port }, () => {
          socket.write(
            `GET ${rawTarget} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
          );
        });
        socket.on('data', (chunk) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        socket.on('error', rejectReq);
        socket.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const headerBlock = text.split('\r\n\r\n', 1)[0] ?? '';
          const statusLine = headerBlock.split('\r\n', 1)[0] ?? '';
          const match = /^HTTP\/\d\.\d (\d{3})/.exec(statusLine);
          resolveReq({ status: match ? Number(match[1]) : 0, rawHeaders: headerBlock });
        });
      });

    for (const blockedTarget of [
      '/%2e%2e/secret.txt',
      '/assets/../../secret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      '//api/secret',
      '//_mp/foo',
      '/assets/%2e%2e/api/foo',
      '/escaped-dir/does-not-exist.txt',
      '/real-dir-dangling-idx',
    ]) {
      const tcpRes = await sendRawGet(blockedTarget);
      expect(tcpRes.status, `TCP GET ${blockedTarget}`).toBe(404);
    }

    const safeManifest = await sendRawGet('/assets/../manifest.webmanifest');
    expect(safeManifest.status).toBe(200);
    expect(safeManifest.rawHeaders.toLowerCase()).toContain('cache-control: public, max-age=3600');

    const safeSpa = await sendRawGet('/app/settings?tab=models');
    expect(safeSpa.status).toBe(200);
  });

  test('app.ts and static-spa.ts contain zero synchronous filesystem calls', () => {
    const appSource = readFileSync(resolve(import.meta.dirname, '../src/app.ts'), 'utf8');
    const staticSource = readFileSync(
      resolve(import.meta.dirname, '../src/lib/static-spa.ts'),
      'utf8',
    );
    const syncFsPattern = /\b(?:existsSync|statSync|lstatSync|readFileSync|realpathSync)\b/;
    expect(appSource).not.toMatch(syncFsPattern);
    expect(staticSource).not.toMatch(syncFsPattern);
  });
});

describe('F12 Settings GET conditionalGet() and negative no-store security controls', () => {
  async function assertRouteConditionalGet(s: TestServer, path: string): Promise<string> {
    const first = await s.app.request(path);
    expect(first.status, `GET ${path}`).toBe(200);
    const etag = first.headers.get('etag') ?? '';
    expect(etag, `GET ${path} etag`).toMatch(WEAK_SHA1_ETAG_RE);
    const cc = first.headers.get('cache-control') ?? '';
    expect(cc, `GET ${path} cache-control`).toContain('private');
    expect(cc, `GET ${path} cache-control`).toContain('no-cache');
    const vary = (first.headers.get('vary') ?? '').toLowerCase();
    for (const part of VARY_PARTS) {
      expect(vary, `GET ${path} vary`).toContain(part);
    }
    await first.text();

    const hit = await s.app.request(path, { headers: { 'if-none-match': etag } });
    expect(hit.status, `GET ${path} 304`).toBe(304);
    expect(hit.headers.get('etag')).toBe(etag);
    expect(await hit.text()).toBe('');
    return etag;
  }

  test('all 12 safe Settings GET routes return weak ETag and 304 while sensitive routes stay uncached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              tag_name: 'desktop-v0.1.999',
              published_at: '2026-12-16T00:00:00Z',
              html_url: 'https://github.com/xiechimon/cairn/releases/tag/desktop-v0.1.999',
              assets: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const acpDir = makeTestTempDir('cairn-m2c-acp-safe-');
    cleanups.push(() => rmSync(acpDir, { recursive: true, force: true }));
    const isolatedAcp = new AcpRegistryService({
      cachePath: join(acpDir, 'registry.json'),
      matrixPath: join(acpDir, 'matrix.json'),
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            version: '1.0.0',
            agents: [
              {
                id: 'demo-acp',
                name: 'Demo ACP',
                description: 'Demo ACP agent',
                distribution: { npx: { package: 'demo-acp' } },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    vi.spyOn(getAcpRegistryService(), 'getSnapshot').mockImplementation((opts) =>
      isolatedAcp.getSnapshot(opts),
    );

    const s = bootServer();
    cleanups.push(() => s.dispose());

    const activeSkillDir = join(s.skillsDir, 'demo-skill');
    mkdirSync(activeSkillDir, { recursive: true });
    writeFileSync(
      join(activeSkillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: A demo skill\n---\nBody v1\n',
    );
    const archiveTargetDir = join(s.skillsDir, 'old-skill');
    mkdirSync(archiveTargetDir, { recursive: true });
    writeFileSync(
      join(archiveTargetDir, 'SKILL.md'),
      '---\nname: old-skill\ndescription: Archived skill\n---\nOld\n',
    );
    archiveSkill(
      s.db,
      s.skillsDir,
      { id: 'old-skill', dir: archiveTargetDir, dirName: 'old-skill' },
      Date.now(),
    );

    const safePaths = [
      `/api/teams/${s.team.id}/mcp-servers`,
      '/api/capabilities',
      `/api/teams/${s.team.id}/archived-skills`,
      `/api/teams/${s.team.id}/skills/demo-skill`,
      `/api/teams/${s.team.id}/skills/demo-skill/file?fileName=SKILL.md`,
      `/api/teams/${s.team.id}/acp/registry`,
      `/api/teams/${s.team.id}/github/connection`,
      `/api/teams/${s.team.id}/mcp-connectors/directory`,
      `/api/teams/${s.team.id}/mcp-connectors`,
      `/api/teams/${s.team.id}/mcp-connectors/github`,
      `/api/teams/${s.team.id}/memories`,
      '/api/release/desktop',
    ];

    const etags = new Map<string, string>();
    for (const path of safePaths) {
      etags.set(path, await assertRouteConditionalGet(s, path));
    }

    const filePath = `/api/teams/${s.team.id}/skills/demo-skill/file?fileName=SKILL.md`;
    writeFileSync(
      join(activeSkillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: A demo skill\n---\nBody v2\n',
    );
    const updatedFile = await s.app.request(filePath, {
      headers: { 'if-none-match': etags.get(filePath) ?? '' },
    });
    expect(updatedFile.status).toBe(200);
    expect(updatedFile.headers.get('etag')).not.toBe(etags.get(filePath));

    const secretsRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/secrets`);
    expect(secretsRes.status).toBe(200);
    expect(secretsRes.headers.get('cache-control')).toBe('no-store');
    expect(secretsRes.headers.get('etag')).toBeNull();

    const secretsAuditRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/secrets/audit`);
    expect(secretsAuditRes.status).toBe(200);
    expect(secretsAuditRes.headers.get('cache-control')).toBe('no-store');
    expect(secretsAuditRes.headers.get('etag')).toBeNull();

    const hereRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/machines/here`);
    expect(hereRes.status).toBe(200);
    expect(hereRes.headers.get('cache-control')).toBe('no-store');
    expect(hereRes.headers.get('etag')).toBeNull();

    const userMeRes = await req(s.app, 'GET', '/api/user/me');
    expect(userMeRes.status).toBe(200);
    expect(userMeRes.headers.get('etag')).toBeNull();
  });

  test('GET /api/teams/:id/acp/registry returns 304 across real AcpRegistryService live-to-cache and offline fallback ticks and busts on catalog update', async () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());
    const path = `/api/teams/${s.team.id}/acp/registry`;

    const liveDir = makeTestTempDir('cairn-m2c-acp-live-');
    cleanups.push(() => rmSync(liveDir, { recursive: true, force: true }));
    let catalogVersion = '1.0.0';
    let agents = [
      {
        id: 'agent-alpha',
        name: 'Agent Alpha',
        description: 'Alpha agent',
        distribution: { npx: { package: 'agent-alpha' } },
      },
    ];
    let liveFetchCount = 0;
    const liveService = new AcpRegistryService({
      cachePath: join(liveDir, 'registry.json'),
      matrixPath: join(liveDir, 'matrix.json'),
      fetchFn: async () => {
        liveFetchCount += 1;
        return new Response(JSON.stringify({ version: catalogVersion, agents }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const getSnapshotSpy = vi
      .spyOn(getAcpRegistryService(), 'getSnapshot')
      .mockImplementation((opts) => liveService.getSnapshot(opts));

    const parseAcpBody = (
      raw: unknown,
    ): { source: string; version: string; total: number; fetchedAt: string } => {
      if (typeof raw !== 'object' || raw === null) throw new Error('expected JSON object');
      if (
        !('source' in raw) ||
        typeof raw.source !== 'string' ||
        !('version' in raw) ||
        typeof raw.version !== 'string' ||
        !('total' in raw) ||
        typeof raw.total !== 'number' ||
        !('fetchedAt' in raw) ||
        typeof raw.fetchedAt !== 'string'
      ) {
        throw new Error('unexpected ACP registry payload shape');
      }
      return {
        source: raw.source,
        version: raw.version,
        total: raw.total,
        fetchedAt: raw.fetchedAt,
      };
    };

    const firstLive = await s.app.request(path);
    expect(firstLive.status).toBe(200);
    const liveEtag = firstLive.headers.get('etag') ?? '';
    expect(liveEtag).toMatch(WEAK_SHA1_ETAG_RE);
    const firstBody = parseAcpBody(await firstLive.json());
    expect(firstBody.source).toBe('live');
    expect(firstBody.total).toBe(1);
    expect(liveFetchCount).toBe(1);

    const cachedReval = await s.app.request(path, { headers: { 'if-none-match': liveEtag } });
    expect(cachedReval.status).toBe(304);
    expect(cachedReval.headers.get('etag')).toBe(liveEtag);
    expect(await cachedReval.text()).toBe('');
    expect(liveFetchCount).toBe(1);

    const cachedFull = await s.app.request(path);
    expect(cachedFull.status).toBe(200);
    expect(cachedFull.headers.get('etag')).toBe(liveEtag);
    const cachedBody = parseAcpBody(await cachedFull.json());
    expect(cachedBody.source).toBe('cache');

    catalogVersion = '1.1.0';
    agents = [
      ...agents,
      {
        id: 'agent-beta',
        name: 'Agent Beta',
        description: 'Beta agent',
        distribution: { npx: { package: 'agent-beta' } },
      },
    ];
    const refreshed = await s.app.request(`${path}?refresh=1`, {
      headers: { 'if-none-match': liveEtag },
    });
    expect(refreshed.status).toBe(200);
    const refreshedEtag = refreshed.headers.get('etag') ?? '';
    expect(refreshedEtag).toMatch(WEAK_SHA1_ETAG_RE);
    expect(refreshedEtag).not.toBe(liveEtag);
    const refreshedBody = parseAcpBody(await refreshed.json());
    expect(refreshedBody.version).toBe('1.1.0');
    expect(refreshedBody.total).toBe(2);
    expect(liveFetchCount).toBe(2);

    const fallbackDir = makeTestTempDir('cairn-m2c-acp-fallback-');
    cleanups.push(() => rmSync(fallbackDir, { recursive: true, force: true }));
    const fallbackService = new AcpRegistryService({
      cachePath: join(fallbackDir, 'registry.json'),
      matrixPath: join(fallbackDir, 'matrix.json'),
      fetchFn: async () => new Response('service unavailable', { status: 503 }),
    });
    getSnapshotSpy.mockImplementation((opts) => fallbackService.getSnapshot(opts));

    const fb1 = await s.app.request(path);
    expect(fb1.status).toBe(200);
    const fbEtag = fb1.headers.get('etag') ?? '';
    expect(fbEtag).toMatch(WEAK_SHA1_ETAG_RE);
    const fbBody1 = parseAcpBody(await fb1.json());
    expect(fbBody1.source).toBe('fallback');
    expect(fbBody1.version).toBe('fallback');
    expect(fbBody1.total).toBeGreaterThanOrEqual(6);

    await new Promise((done) => setTimeout(done, 10));
    const directSnap2 = await fallbackService.getSnapshot();
    expect(directSnap2.source).toBe('fallback');
    expect(directSnap2.fetchedAt).not.toBe(fbBody1.fetchedAt);

    const fb2 = await s.app.request(path, { headers: { 'if-none-match': fbEtag } });
    expect(fb2.status).toBe(304);
    expect(fb2.headers.get('etag')).toBe(fbEtag);
    expect(await fb2.text()).toBe('');
  });
});
