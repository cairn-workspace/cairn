import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeCredentialFingerprint,
  loadHostDiscoveryCache,
  saveHostDiscoveryCache,
} from '../src/runtime/oar/runner-accounts/host-discovery-cache.js';

const dirs: string[] = [];
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), 'cairn-hdc-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('host-discovery-cache error visibility', () => {
  it('stays quiet on ENOENT and warns on corrupt JSON', () => {
    const d = mk();
    const w: string[] = [];
    expect(loadHostDiscoveryCache(join(d, 'missing.json'), (m) => w.push(m))).toEqual({});
    expect(w).toEqual([]);
    const p = join(d, 'bad.json');
    writeFileSync(p, '{bad', 'utf8');
    expect(loadHostDiscoveryCache(p, (m) => w.push(m))).toEqual({});
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('[host-discovery-cache] load failed');
  });

  it('warns when save path is blocked by a regular file', () => {
    const d = mk();
    const blk = join(d, 'blk');
    writeFileSync(blk, 'x', 'utf8');
    const w: string[] = [];
    saveHostDiscoveryCache(join(blk, 'cache.json'), {}, (m) => w.push(m));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('[host-discovery-cache] save failed');
  });

  it('fingerprints existing files and ignores missing paths quietly', () => {
    const d = mk();
    const ex = join(d, 'cred.json');
    writeFileSync(ex, '{}', 'utf8');
    const w: string[] = [];
    expect(computeCredentialFingerprint([join(d, 'nope.json'), ex], (m) => w.push(m))).toContain(
      ex,
    );
    expect(w).toEqual([]);
  });
});
