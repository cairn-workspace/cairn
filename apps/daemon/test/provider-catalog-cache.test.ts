import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeBinaryFingerprint,
  createProviderCatalogCache,
} from '../src/runtime/oar/provider-catalog-cache.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-catalog-cache-'));
  tempDirs.push(dir);
  return dir;
}

function entryFor(
  runtime: OarRuntimeInventoryEntry['runtime'],
  overrides: Partial<OarRuntimeInventoryEntry> = {},
): OarRuntimeInventoryEntry {
  return {
    runtime,
    installState: 'available',
    version: '1.2.3',
    installable: true,
    authState: 'logged_in',
    models: [{ id: 'model-a', name: 'Model A' }],
    probedAt: 1_700_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('provider catalog cache', () => {
  it('persists atomically and hits across restart when binary fingerprint matches', () => {
    const dir = makeTempDir();
    const binPath = join(dir, 'claude');
    const cachePath = join(dir, 'provider-catalog-cache.json');
    writeFileSync(binPath, 'binary-v1');

    const writer = createProviderCatalogCache({ filePath: cachePath, now: () => 1_000 });
    const saved = writer.set('claude', binPath, entryFor('claude'));
    expect(saved).toBe(true);
    expect(existsSync(cachePath)).toBe(true);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const reader = createProviderCatalogCache({ filePath: cachePath });
    const fp = computeBinaryFingerprint(binPath, '1.2.3');
    expect(fp).toBeDefined();
    expect(reader.get('claude', fp ?? '')?.models?.map((m) => m.id)).toEqual(['model-a']);

    const hydrated = reader.hydrateMatching();
    expect(hydrated.invalidated).toEqual([]);
    expect(hydrated.matched.map((e) => e.runtime)).toEqual(['claude']);
  });

  it('invalidates automatically when binary mtime, size, version, or existence changes', () => {
    const dir = makeTempDir();
    const binMtime = join(dir, 'codex');
    const binSize = join(dir, 'gemini');
    const binDeleted = join(dir, 'devin');
    const cachePath = join(dir, 'cache.json');
    writeFileSync(binMtime, 'codex-bin');
    writeFileSync(binSize, 'short');
    writeFileSync(binDeleted, 'gone-soon');

    const cache = createProviderCatalogCache({ filePath: cachePath });
    cache.set('codex', binMtime, entryFor('codex'));
    cache.set('antigravity', binSize, entryFor('antigravity'));
    cache.set('devin', binDeleted, entryFor('devin'));

    const future = new Date(Date.now() + 60_000);
    utimesSync(binMtime, future, future);
    writeFileSync(binSize, 'much-longer-upgraded-binary');
    rmSync(binDeleted);

    const reloaded = createProviderCatalogCache({ filePath: cachePath });
    const hydrated = reloaded.hydrateMatching();
    expect(hydrated.matched).toEqual([]);
    expect(hydrated.invalidated).toEqual(['antigravity', 'codex', 'devin']);
    expect(reloaded.snapshot()).toEqual([]);

    const versioned = createProviderCatalogCache({ filePath: cachePath });
    versioned.set('codex', binMtime, entryFor('codex', { version: '2.0.0' }));
    const wrongVersionFp = computeBinaryFingerprint(binMtime, '2.0.1');
    expect(versioned.get('codex', wrongVersionFp ?? '')).toBeUndefined();
  });

  it('recovers cleanly from corrupted JSON or leftover tmp files and ignores non-available entries', () => {
    const dir = makeTempDir();
    const cachePath = join(dir, 'cache.json');
    const binPath = join(dir, 'claude');
    writeFileSync(binPath, 'bin');
    writeFileSync(cachePath, '{not valid json');
    writeFileSync(`${cachePath}.123.1.tmp`, 'partial');

    const logs: string[] = [];
    const recovered = createProviderCatalogCache({
      filePath: cachePath,
      log: (line) => logs.push(line),
    });
    expect(recovered.snapshot()).toEqual([]);
    expect(logs.some((line) => line.includes('corrupted'))).toBe(true);

    expect(
      recovered.set('claude', binPath, entryFor('claude', { installState: 'not_found' })),
    ).toBe(false);
    expect(recovered.set('claude', binPath, entryFor('claude'))).toBe(true);
    expect(JSON.parse(readFileSync(cachePath, 'utf8')).version).toBe(1);

    recovered.invalidate('claude');
    expect(recovered.snapshot()).toEqual([]);
  });
  it('drops retired or unknown runtime entries when loading persisted cache from disk', () => {
    const dir = makeTempDir();
    const cachePath = join(dir, 'cache.json');
    const binPath = join(dir, 'claude');
    writeFileSync(binPath, 'bin');
    const fp = computeBinaryFingerprint(binPath, '1.0.0');
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        entries: {
          claude: {
            runtime: 'claude',
            command: binPath,
            fingerprint: fp,
            cachedAt: 1_750_000_000_000,
            entry: entryFor('claude'),
          },
          'retired-non-mcp-harness': {
            runtime: 'retired-non-mcp-harness',
            command: binPath,
            fingerprint: fp,
            cachedAt: 1_750_000_000_000,
            entry: { ...entryFor('claude'), runtime: 'retired-non-mcp-harness' },
          },
        },
      }),
    );

    const loaded = createProviderCatalogCache({ filePath: cachePath });
    expect(loaded.snapshot().map((e) => e.runtime)).toEqual(['claude']);
  });
});
