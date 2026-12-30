import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('packages/shared MECE bucket consolidation (#8199)', () => {
  it('places dune contracts, client-host protocol schemas, and cjk-fts5 in canonical buckets', () => {
    const canonicalPaths = [
      'packages/shared/src/contracts/dune-roles.ts',
      'packages/shared/src/contracts/dune-slots.ts',
      'packages/shared/src/protocol/host-switch-schema.ts',
      'packages/shared/src/protocol/runner-capabilities.ts',
      'packages/shared/src/tools/cjk-fts5.ts',
    ];
    for (const rel of canonicalPaths) {
      expect(existsSync(resolve(repoRoot, rel)), rel).toBe(true);
    }

    const removedPaths = [
      'packages/shared/src/dune-roles.ts',
      'packages/shared/src/dune-slots.ts',
      'packages/shared/src/client-host',
      'packages/shared/src/search',
    ];
    for (const rel of removedPaths) {
      expect(existsSync(resolve(repoRoot, rel)), rel).toBe(false);
    }
  });

  it('keeps scripts/gates/architecture/ratchets/shared.json tightened without retired legacy dirs', () => {
    const ratchet = JSON.parse(
      readFileSync(resolve(repoRoot, 'scripts/gates/architecture/ratchets/shared.json'), 'utf8'),
    ) as { legacyDirs: string[]; unplacedRootFiles: string[] };
    for (const dir of ['client-host', 'icons', 'search', 'styles', 'vendor-open-design']) {
      expect(ratchet.legacyDirs).not.toContain(dir);
    }
    expect(ratchet.unplacedRootFiles).not.toContain('brand-mark.ts');
  });
});
