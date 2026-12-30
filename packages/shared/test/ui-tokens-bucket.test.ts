import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SHARED_ROOT = resolve(TEST_DIR, '..');
const SRC_ROOT = join(SHARED_ROOT, 'src');

describe('packages/shared/src/ui-tokens MECE bucket (#8199)', () => {
  test('consolidates tokens, icons, brand-mark, and vendor-open-design into src/ui-tokens', () => {
    const expectedFiles = [
      'ui-tokens/tokens.css',
      'ui-tokens/brand-mark.ts',
      'ui-tokens/lobehub-mono.ts',
      'ui-tokens/lobehub-brand-colors.ts',
      'ui-tokens/LICENSE.lobehub',
      'ui-tokens/vendor-open-design/comment-bridge.ts',
      'ui-tokens/vendor-open-design/snapshot-bridge.ts',
      'ui-tokens/vendor-open-design/LICENSE',
      'ui-tokens/vendor-open-design/NOTICE.md',
    ];
    for (const rel of expectedFiles) {
      expect(existsSync(join(SRC_ROOT, rel)), `missing ${rel}`).toBe(true);
    }

    const retiredPaths = ['styles', 'icons', 'vendor-open-design', 'brand-mark.ts'];
    for (const rel of retiredPaths) {
      expect(existsSync(join(SRC_ROOT, rel)), `legacy path still exists: ${rel}`).toBe(false);
    }
  });

  test('all UI token subpath exports in package.json resolve inside src/ui-tokens', () => {
    const pkg = JSON.parse(readFileSync(join(SHARED_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string>;
    };
    const subpaths = [
      './brand-mark',
      './styles/tokens.css',
      './icons/lobehub-mono',
      './icons/lobehub-brand-colors',
      './vendor-open-design/comment-bridge',
      './vendor-open-design/snapshot-bridge',
    ];
    for (const key of subpaths) {
      const target = pkg.exports[key];
      expect(target, `missing export ${key}`).toBeDefined();
      if (target === undefined) throw new Error(`missing export ${key}`);
      expect(target.startsWith('./src/ui-tokens/'), `${key} -> ${target}`).toBe(true);
      expect(existsSync(resolve(SHARED_ROOT, target)), `unresolved ${target}`).toBe(true);
    }
  });
});
