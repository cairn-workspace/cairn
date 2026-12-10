import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pruneStagedRunner } from './prune-staged-runner.mjs';

function writeTreeFile(root: string, rel: string, content = ''): string {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  return full;
}

describe('pruneStagedRunner', () => {
  it('removes declaration, sourcemap, markdown, and test/doc files while keeping runtime assets intact', () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-prune-runner-'));
    try {
      writeTreeFile(root, 'package.json', '{"name":"runner"}');
      writeTreeFile(root, 'dist/cli.mjs', 'export {}');
      writeTreeFile(root, 'dist/cli.d.ts', 'export {};');
      writeTreeFile(root, 'dist/cli.mjs.map', '{}');
      writeTreeFile(root, 'src/index.ts', 'export const x = 1;');
      writeTreeFile(root, 'README.md', '# runner');
      writeTreeFile(root, 'node_modules/pkg/index.js', 'module.exports = {};');
      writeTreeFile(root, 'node_modules/pkg/index.d.ts', 'export {};');
      writeTreeFile(root, 'node_modules/pkg/mod.d.mts', 'export {};');
      writeTreeFile(root, 'node_modules/pkg/mod.d.cts', 'export {};');
      writeTreeFile(root, 'node_modules/pkg/index.js.map', '{}');
      writeTreeFile(root, 'node_modules/pkg/README.md', '# pkg');
      writeTreeFile(root, 'node_modules/pkg/LICENSE', 'MIT');
      writeTreeFile(root, 'node_modules/pkg/native.node', 'bin');
      writeTreeFile(root, 'node_modules/pkg/worker.wasm', 'wasm');
      writeTreeFile(root, 'node_modules/pkg/__tests__/a.test.js', 'test');
      writeTreeFile(root, 'node_modules/pkg/test/spec.js', 'test');
      writeTreeFile(root, 'node_modules/pkg/tests/spec.js', 'test');
      writeTreeFile(root, 'node_modules/pkg/docs/guide.md', 'doc');
      writeTreeFile(root, 'node_modules/pkg/examples/demo.js', 'demo');

      const stats = pruneStagedRunner(root);
      expect(stats.removedFiles).toBeGreaterThan(0);
      expect(existsSync(join(root, 'dist/cli.mjs'))).toBe(true);
      expect(existsSync(join(root, 'package.json'))).toBe(true);
      expect(existsSync(join(root, 'node_modules/pkg/index.js'))).toBe(true);
      expect(existsSync(join(root, 'node_modules/pkg/LICENSE'))).toBe(true);
      expect(existsSync(join(root, 'node_modules/pkg/native.node'))).toBe(true);
      expect(existsSync(join(root, 'node_modules/pkg/worker.wasm'))).toBe(true);

      expect(existsSync(join(root, 'dist/cli.d.ts'))).toBe(false);
      expect(existsSync(join(root, 'dist/cli.mjs.map'))).toBe(false);
      expect(existsSync(join(root, 'src/index.ts'))).toBe(false);
      expect(existsSync(join(root, 'README.md'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/index.d.ts'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/mod.d.mts'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/mod.d.cts'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/index.js.map'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/README.md'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/__tests__'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/test'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/tests'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/docs'))).toBe(false);
      expect(existsSync(join(root, 'node_modules/pkg/examples'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
