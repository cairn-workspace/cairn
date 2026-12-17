import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';
import type { Hono } from 'hono';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
};

const API_PREFIXES = ['/api/', '/_mp/'];
const HASHED_ASSET_CACHE = 'public, max-age=31536000, immutable';
const UNHASHED_FILE_CACHE = 'public, max-age=3600';
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_CACHE_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_COMPRESS_THRESHOLD_BYTES = 1024;
const DEFAULT_RACILY_CLEAN_MS = 20;

export interface StaticSpaOptions {
  readonly maxCacheBytes?: number;
  readonly maxEntries?: number;
  readonly maxCacheFileBytes?: number;
  readonly compressThresholdBytes?: number;
  readonly racilyCleanMs?: number;
  readonly now?: () => number;
  readonly onReadFile?: (filePath: string) => void;
  readonly onCompress?: (filePath: string, encoding: 'br' | 'gzip') => void;
}

interface CachedStaticFile {
  readonly realPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly safeToReuse: boolean;
  readonly contentType: string;
  readonly compressible: boolean;
  readonly etag: string;
  readonly raw: Uint8Array<ArrayBuffer>;
  br: Uint8Array<ArrayBuffer> | undefined;
  gzip: Uint8Array<ArrayBuffer> | undefined;
  brIncompressible: boolean;
  gzipIncompressible: boolean;
  brPromise: Promise<Uint8Array<ArrayBuffer> | null> | undefined;
  gzipPromise: Promise<Uint8Array<ArrayBuffer> | null> | undefined;
  totalBytes: number;
}

function contentTypeOf(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (!Object.hasOwn(CONTENT_TYPES, ext)) return 'application/octet-stream';
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

function isCompressibleContentType(contentType: string): boolean {
  const mime = (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
  return (
    mime.startsWith('text/') ||
    mime === 'application/javascript' ||
    mime === 'application/json' ||
    mime === 'image/svg+xml' ||
    mime === 'application/manifest+json'
  );
}

function toOwnedBytes(buf: Buffer): Uint8Array<ArrayBuffer> {
  if (buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return copy;
}

function isStatSafeToReuse(st: BigIntStats, nowMs: number, racilyCleanMs: number): boolean {
  if (racilyCleanMs <= 0) return true;
  const latestNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  const latestMs = Number(latestNs / 1_000_000n);
  return nowMs - latestMs >= racilyCleanMs;
}

function statMatches(entry: CachedStaticFile, st: BigIntStats): boolean {
  return (
    entry.dev === st.dev &&
    entry.ino === st.ino &&
    entry.size === st.size &&
    entry.mtimeNs === st.mtimeNs &&
    entry.ctimeNs === st.ctimeNs
  );
}

function isWithinRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function incomingUrlOf(env: unknown): string | null {
  if (typeof env !== 'object' || env === null || !('incoming' in env)) return null;
  const { incoming } = env;
  if (typeof incoming !== 'object' || incoming === null || !('url' in incoming)) return null;
  return typeof incoming.url === 'string' ? incoming.url : null;
}

function rawPathnameOf(rawUrl: string): string {
  let withoutScheme = rawUrl;
  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/.exec(rawUrl);
  if (schemeMatch !== null) {
    withoutScheme = rawUrl.slice(schemeMatch[0].length) || '/';
  }
  const queryIdx = withoutScheme.indexOf('?');
  const hashIdx = withoutScheme.indexOf('#');
  let end = withoutScheme.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return withoutScheme.slice(0, end);
}

function hasEscapingDotSegment(relPath: string): boolean {
  let depth = 0;
  for (const segment of relPath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) return true;
    } else {
      depth += 1;
    }
  }
  return false;
}

async function statBigInt(filePath: string): Promise<BigIntStats | null> {
  try {
    return await stat(filePath, { bigint: true });
  } catch {
    return null;
  }
}

async function lstatBigInt(filePath: string): Promise<BigIntStats | null> {
  try {
    return await lstat(filePath, { bigint: true });
  } catch {
    return null;
  }
}

async function realpathSafe(filePath: string): Promise<string | null> {
  try {
    return await realpath(filePath);
  } catch {
    return null;
  }
}

function splitIfNoneMatch(header: string): string[] {
  const tags: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (ch === '"' && header[i - 1] !== '\\') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      tags.push(header.slice(start, i).trim());
      start = i + 1;
    }
  }
  tags.push(header.slice(start).trim());
  return tags;
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const trimmed = header.trim();
  if (trimmed === '') return false;
  if (trimmed === '*') return true;
  const target = stripWeakPrefix(etag);
  for (const token of splitIfNoneMatch(trimmed)) {
    if (token === '*') return true;
    if (token !== '' && stripWeakPrefix(token) === target) return true;
  }
  return false;
}

export function selectStaticEncoding(header: string | undefined): 'br' | 'gzip' | null {
  if (header === undefined || header.trim() === '') return null;
  const explicit = new Map<string, number>();
  let wildcardQ: number | undefined;
  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const segments = trimmed.split(';');
    const name = (segments[0] ?? '').trim().toLowerCase();
    if (name === '') continue;
    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = (segments[i] ?? '').trim();
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== 'q') continue;
      const rawQ = param.slice(eqIdx + 1).trim();
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawQ)) {
        q = 0;
      } else {
        q = Number(rawQ);
      }
    }
    if (name === '*') {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    } else {
      const prev = explicit.get(name);
      explicit.set(name, prev === undefined ? q : prev === 0 || q === 0 ? 0 : Math.max(prev, q));
    }
  }
  const brQ = explicit.has('br') ? (explicit.get('br') ?? 0) : (wildcardQ ?? 0);
  const gzipQ = explicit.has('gzip') ? (explicit.get('gzip') ?? 0) : (wildcardQ ?? 0);
  if (brQ <= 0 && gzipQ <= 0) return null;
  return brQ >= gzipQ ? 'br' : 'gzip';
}

export function registerStaticSpa(app: Hono, webDir: string, options?: StaticSpaOptions): void {
  const root = resolve(webDir);
  const indexFile = join(root, 'index.html');
  const assetsPrefix = join(root, 'assets') + sep;
  const apiDir = join(root, 'api');
  const mpDir = join(root, '_mp');
  const maxCacheBytes = options?.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxCacheFileBytes = options?.maxCacheFileBytes ?? DEFAULT_MAX_CACHE_FILE_BYTES;
  const compressThresholdBytes =
    options?.compressThresholdBytes ?? DEFAULT_COMPRESS_THRESHOLD_BYTES;
  const racilyCleanMs = options?.racilyCleanMs ?? DEFAULT_RACILY_CLEAN_MS;
  const now = options?.now ?? Date.now;

  const cache = new Map<string, CachedStaticFile>();
  const inFlightReads = new Map<string, Promise<CachedStaticFile | null>>();
  let totalCachedBytes = 0;
  let cachedRealRoot: string | null = null;

  async function resolveRealRoot(): Promise<string | null> {
    if (cachedRealRoot !== null) return cachedRealRoot;
    const resolved = await realpathSafe(root);
    if (resolved !== null) cachedRealRoot = resolved;
    return resolved;
  }

  function evictKey(key: string): void {
    const existing = cache.get(key);
    if (existing === undefined) return;
    cache.delete(key);
    totalCachedBytes = Math.max(0, totalCachedBytes - existing.totalBytes);
  }

  function evictIfNeeded(protectedKey: string): void {
    for (const [key, entry] of cache) {
      if (cache.size <= maxEntries && totalCachedBytes <= maxCacheBytes) break;
      if (key === protectedKey) continue;
      cache.delete(key);
      totalCachedBytes = Math.max(0, totalCachedBytes - entry.totalBytes);
    }
    if (cache.size > maxEntries || totalCachedBytes > maxCacheBytes) {
      evictKey(protectedKey);
    }
  }

  function putCache(key: string, entry: CachedStaticFile): void {
    evictKey(key);
    if (
      !entry.safeToReuse ||
      maxEntries <= 0 ||
      maxCacheBytes <= 0 ||
      entry.raw.byteLength > maxCacheFileBytes ||
      entry.raw.byteLength > maxCacheBytes
    ) {
      return;
    }
    cache.set(key, entry);
    totalCachedBytes += entry.totalBytes;
    evictIfNeeded(key);
  }

  async function readStaticFile(
    filePath: string,
    realFilePath: string,
  ): Promise<CachedStaticFile | null> {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(realFilePath, 'r');
      const readAtMs = now();
      const fdStat = await fh.stat({ bigint: true });
      if (!fdStat.isFile()) return null;
      options?.onReadFile?.(filePath);
      const rawBuf = await fh.readFile();
      const raw = toOwnedBytes(rawBuf);
      const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
      const contentType = contentTypeOf(filePath);
      const compressible =
        isCompressibleContentType(contentType) && raw.byteLength >= compressThresholdBytes;
      const safeToReuse =
        raw.byteLength === Number(fdStat.size) &&
        isStatSafeToReuse(fdStat, readAtMs, racilyCleanMs);
      return {
        realPath: realFilePath,
        dev: fdStat.dev,
        ino: fdStat.ino,
        size: fdStat.size,
        mtimeNs: fdStat.mtimeNs,
        ctimeNs: fdStat.ctimeNs,
        safeToReuse,
        contentType,
        compressible,
        etag: `W/"${digest}"`,
        raw,
        br: undefined,
        gzip: undefined,
        brIncompressible: false,
        gzipIncompressible: false,
        brPromise: undefined,
        gzipPromise: undefined,
        totalBytes: raw.byteLength,
      };
    } catch {
      return null;
    } finally {
      if (fh !== null) {
        await fh.close().catch(() => {});
      }
    }
  }

  async function loadEntry(
    filePath: string,
    realFilePath: string,
    st: BigIntStats,
  ): Promise<CachedStaticFile | null> {
    const cached = cache.get(filePath);
    if (cached?.safeToReuse && cached.realPath === realFilePath && statMatches(cached, st)) {
      cache.delete(filePath);
      cache.set(filePath, cached);
      return cached;
    }
    evictKey(filePath);
    const canCoalesce = isStatSafeToReuse(st, now(), racilyCleanMs);
    const flightKey = `${filePath}:${realFilePath}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    if (canCoalesce) {
      const inFlight = inFlightReads.get(flightKey);
      if (inFlight !== undefined) return inFlight;
    }
    const readPromise = readStaticFile(filePath, realFilePath).then((entry) => {
      if (entry !== null) putCache(filePath, entry);
      return entry;
    });
    if (canCoalesce) {
      inFlightReads.set(flightKey, readPromise);
      try {
        return await readPromise;
      } finally {
        if (inFlightReads.get(flightKey) === readPromise) {
          inFlightReads.delete(flightKey);
        }
      }
    }
    return readPromise;
  }

  async function getCompressed(
    filePath: string,
    entry: CachedStaticFile,
    encoding: 'br' | 'gzip',
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    if (encoding === 'br') {
      if (entry.br !== undefined) return entry.br;
      if (entry.brIncompressible) return null;
      if (entry.brPromise !== undefined) return entry.brPromise;
      const promise = (async () => {
        options?.onCompress?.(filePath, 'br');
        const buf = await brotliAsync(entry.raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: entry.raw.byteLength,
          },
        });
        const compressed = toOwnedBytes(buf);
        if (compressed.byteLength >= entry.raw.byteLength) {
          entry.brIncompressible = true;
          return null;
        }
        entry.br = compressed;
        if (cache.get(filePath) === entry) {
          entry.totalBytes += compressed.byteLength;
          totalCachedBytes += compressed.byteLength;
          evictIfNeeded(filePath);
        }
        return compressed;
      })();
      entry.brPromise = promise;
      try {
        return await promise;
      } finally {
        if (entry.brPromise === promise) entry.brPromise = undefined;
      }
    }
    if (entry.gzip !== undefined) return entry.gzip;
    if (entry.gzipIncompressible) return null;
    if (entry.gzipPromise !== undefined) return entry.gzipPromise;
    const promise = (async () => {
      options?.onCompress?.(filePath, 'gzip');
      const buf = await gzipAsync(entry.raw);
      const compressed = toOwnedBytes(buf);
      if (compressed.byteLength >= entry.raw.byteLength) {
        entry.gzipIncompressible = true;
        return null;
      }
      entry.gzip = compressed;
      if (cache.get(filePath) === entry) {
        entry.totalBytes += compressed.byteLength;
        totalCachedBytes += compressed.byteLength;
        evictIfNeeded(filePath);
      }
      return compressed;
    })();
    entry.gzipPromise = promise;
    try {
      return await promise;
    } finally {
      if (entry.gzipPromise === promise) entry.gzipPromise = undefined;
    }
  }

  app.get('/*', async (c) => {
    const incomingUrl = incomingUrlOf(c.env);
    if (incomingUrl !== null) {
      let rawDecoded: string;
      try {
        rawDecoded = decodeURIComponent(rawPathnameOf(incomingUrl));
      } catch {
        return c.json({ error: 'Not found' }, 404);
      }
      if (rawDecoded.includes('\0')) {
        return c.json({ error: 'Not found' }, 404);
      }
      const rawRel = rawDecoded.replace(/^\/+/, '');
      if (hasEscapingDotSegment(rawRel)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const rawCandidate = rawRel === '' ? indexFile : resolve(join(root, rawRel));
      if (
        !isWithinRoot(rawCandidate, root) ||
        API_PREFIXES.some((prefix) => `/${rawRel}`.startsWith(prefix)) ||
        isWithinRoot(rawCandidate, apiDir) ||
        isWithinRoot(rawCandidate, mpDir)
      ) {
        return c.json({ error: 'Not found' }, 404);
      }
    }

    const { pathname } = new URL(c.req.url);
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return c.json({ error: 'Not found' }, 404);
    }
    if (decoded.includes('\0')) {
      return c.json({ error: 'Not found' }, 404);
    }
    const rel = decoded.replace(/^\/+/, '');
    if (hasEscapingDotSegment(rel)) {
      return c.json({ error: 'Not found' }, 404);
    }
    if (API_PREFIXES.some((prefix) => `/${rel}`.startsWith(prefix))) {
      return c.json({ error: 'Not found' }, 404);
    }
    const candidate = rel === '' ? indexFile : resolve(join(root, rel));
    if (
      !isWithinRoot(candidate, root) ||
      isWithinRoot(candidate, apiDir) ||
      isWithinRoot(candidate, mpDir)
    ) {
      return c.json({ error: 'Not found' }, 404);
    }
    const realRoot = await resolveRealRoot();
    if (realRoot === null) {
      return c.json({ error: 'Not found' }, 404);
    }
    const realAssetsPrefix = join(realRoot, 'assets') + sep;
    const isAssetRequest = candidate.startsWith(assetsPrefix);

    let filePath = candidate;
    let realFilePath: string | null = null;
    let st: BigIntStats | null = null;

    const realCandidate = await realpathSafe(candidate);
    if (realCandidate !== null) {
      if (!isWithinRoot(realCandidate, realRoot)) {
        evictKey(candidate);
        return c.json({ error: 'Not found' }, 404);
      }
      const candidateStat = await statBigInt(realCandidate);
      if (candidateStat?.isDirectory()) {
        filePath = join(candidate, 'index.html');
        const realDirIndex = await realpathSafe(filePath);
        if (realDirIndex !== null) {
          if (!isWithinRoot(realDirIndex, realRoot)) {
            evictKey(filePath);
            return c.json({ error: 'Not found' }, 404);
          }
          realFilePath = realDirIndex;
          st = await statBigInt(realDirIndex);
        } else if ((await lstatBigInt(filePath))?.isSymbolicLink()) {
          evictKey(filePath);
          return c.json({ error: 'Not found' }, 404);
        }
      } else if (candidateStat?.isFile()) {
        realFilePath = realCandidate;
        st = candidateStat;
      }
    } else {
      let cur = candidate;
      while (cur !== root && isWithinRoot(cur, root)) {
        const curLstat = await lstatBigInt(cur);
        if (curLstat !== null) {
          const realAncestor = await realpathSafe(cur);
          if (realAncestor === null) {
            if (curLstat.isSymbolicLink()) {
              evictKey(candidate);
              return c.json({ error: 'Not found' }, 404);
            }
            break;
          }
          if (!isWithinRoot(realAncestor, realRoot)) {
            evictKey(candidate);
            return c.json({ error: 'Not found' }, 404);
          }
          break;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }

    if (st === null || !st.isFile() || realFilePath === null) {
      evictKey(filePath);
      if (isAssetRequest) {
        return c.json({ error: 'Not found' }, 404);
      }
      const realIndex = await realpathSafe(indexFile);
      if (realIndex === null || !isWithinRoot(realIndex, realRoot)) {
        evictKey(indexFile);
        return c.json({ error: 'Not found' }, 404);
      }
      const indexStat = await statBigInt(realIndex);
      if (indexStat === null || !indexStat.isFile()) {
        evictKey(indexFile);
        return c.json({ error: 'Not found' }, 404);
      }
      filePath = indexFile;
      realFilePath = realIndex;
      st = indexStat;
    }

    const entry = await loadEntry(filePath, realFilePath, st);
    if (entry === null) {
      evictKey(filePath);
      return c.json({ error: 'Not found' }, 404);
    }

    const realIndexPath = join(realRoot, 'index.html');
    const isIndex = filePath === indexFile || realFilePath === realIndexPath;
    const isHashedAsset =
      !isIndex && filePath.startsWith(assetsPrefix) && realFilePath.startsWith(realAssetsPrefix);
    const cacheControl = isIndex
      ? 'no-cache'
      : isHashedAsset
        ? HASHED_ASSET_CACHE
        : UNHASHED_FILE_CACHE;

    if (matchesIfNoneMatch(c.req.header('if-none-match'), entry.etag)) {
      c.header('etag', entry.etag);
      c.header('cache-control', cacheControl);
      if (entry.compressible) c.header('vary', 'Accept-Encoding');
      return c.body(null, 304);
    }

    const requestedEncoding = entry.compressible
      ? selectStaticEncoding(c.req.header('accept-encoding'))
      : null;
    let servedEncoding: 'br' | 'gzip' | null = null;
    let payload: Uint8Array<ArrayBuffer> = entry.raw;
    if (requestedEncoding !== null) {
      const compressed = await getCompressed(filePath, entry, requestedEncoding);
      if (compressed !== null) {
        servedEncoding = requestedEncoding;
        payload = compressed;
      }
    }

    c.header('content-type', entry.contentType);
    c.header('cache-control', cacheControl);
    c.header('etag', entry.etag);
    if (entry.compressible) c.header('vary', 'Accept-Encoding');
    if (servedEncoding !== null) c.header('content-encoding', servedEncoding);
    c.header('content-length', String(payload.byteLength));
    return c.body(payload, 200);
  });
}
