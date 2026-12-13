import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');

function runtimeBareSpecifiers(code: string): string[] {
  const hits = new Set<string>();
  const add = (spec: string) => {
    if (
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      spec.startsWith('node:') ||
      spec.startsWith('#')
    )
      return;
    if (spec === 'better-sqlite3') return;
    hits.add(spec);
  };
  const patterns = [
    // require.resolve("pkg") / createRequire(...).resolve("pkg") / require3.resolve("pkg")
    /\b(?:require\w*|createRequire\([^)]*\))\.resolve\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
    /\bimport\.meta\.resolve\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) add(m[1]!);
  }
  // cursor sdk platform package is resolved via template literal
  if (
    code.match(/resolve\(\s*["'`]@cursor\/sdk-["'`]\s*\+/) ||
    code.match(/resolve\(\s*`@cursor\/sdk-/)
  ) {
    hits.add('@cursor/sdk-<platform>-<arch>/package.json');
  }
  // also catch import.meta.resolve("@cursor/sdk") bare
  for (const m of code.matchAll(
    /\bimport\.meta\.resolve\(\s*["'`](@cursor\/sdk[^"'`]*)["'`]\s*\)/g,
  )) {
    hits.add(m[1]!);
  }
  return [...hits].sort();
}

describe('server release runtime lookups', () => {
  it('dist bundles have no runtime resolve/import of bare specifiers the release does not carry', () => {
    const files = [
      'index.mjs',
      'pi-rpc-entry.mjs',
      'cairn-oar-mcp-bridge.mjs',
      'rehearse-migrations.mjs',
    ];
    const offenders: string[] = [];
    for (const file of files) {
      const p = join(dist, file);
      if (!existsSync(p)) continue;
      const specs = runtimeBareSpecifiers(readFileSync(p, 'utf8'));
      for (const spec of specs) offenders.push(`${file}: ${spec}`);
    }
    expect(offenders).toEqual([]);
  });

  it('bundled paths run from an isolated copy of dist/ with no workspace node_modules', () => {
    if (!existsSync(join(dist, 'index.mjs'))) return;
    const tmp = mkdtempSync(join(tmpdir(), 'cairn-release-lookups-'));
    try {
      const isolatedDist = join(tmp, 'dist');
      cpSync(dist, isolatedDist, { recursive: true });
      // no node_modules anywhere in tmp (and we run from tmp so workspace node_modules are not found)

      const indexUrl = pathToFileURL(join(isolatedDist, 'index.mjs')).href;

      // quickjs-wasi wasm (2 paths) - the shipped file exists and is resolvable as a sibling
      expect(existsSync(join(isolatedDist, 'quickjs.wasm'))).toBe(true);
      const quickjsPath = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {fileURLToPath} from 'node:url'; const p=fileURLToPath(new URL('./quickjs.wasm', ${JSON.stringify(indexUrl)})); process.stdout.write(p);`,
        ],
        { cwd: tmp, encoding: 'utf8' },
      );
      expect(quickjsPath).toBe(join(isolatedDist, 'quickjs.wasm'));
      expect(existsSync(quickjsPath)).toBe(true);

      // typebox (typebox, typebox/compile, typebox/value) - shipped so require.resolve works from the bundle
      const requireFromIndex = createRequire(join(isolatedDist, 'index.mjs'));
      const typeboxEntry = requireFromIndex.resolve('typebox');
      const typeboxCompile = requireFromIndex.resolve('typebox/compile');
      const typeboxValue = requireFromIndex.resolve('typebox/value');
      expect(typeboxEntry.startsWith(isolatedDist)).toBe(true);
      expect(typeboxCompile.startsWith(isolatedDist)).toBe(true);
      expect(typeboxValue.startsWith(isolatedDist)).toBe(true);
      // they actually load
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {createRequire} from 'node:module'; const r=createRequire(${JSON.stringify(join(isolatedDist, 'index.mjs'))}); await import(r.resolve('typebox')); await import(r.resolve('typebox/compile')); await import(r.resolve('typebox/value'));`,
        ],
        { cwd: tmp, encoding: 'utf8' },
      );

      // pi-coding-agent rpc-entry - the shipped entry exists beside dist and the bundle points at it
      expect(existsSync(join(isolatedDist, 'pi-rpc-entry.mjs'))).toBe(true);
      // the index bundle must not resolve the @earendil-works/pi-coding-agent package at runtime
      const indexCode = readFileSync(join(isolatedDist, 'index.mjs'), 'utf8');
      expect(indexCode).not.toMatch(
        /import\.meta\.resolve\(\s*["'`]@earendil-works\/pi-coding-agent/,
      );
      expect(indexCode).not.toMatch(
        /createRequire\([^)]*\)\.resolve\(\s*["'`]@earendil-works\/pi-coding-agent/,
      );

      // cursor sdk - no bare @cursor/sdk runtime resolve remains
      expect(indexCode).not.toMatch(/@cursor\/sdk-"\s*\+/);
      expect(indexCode).not.toMatch(/import\.meta\.resolve\(\s*["'`]@cursor\/sdk["'`]\)/);

      // pi-rpc-entry.mjs also must not carry unshipped bare resolves (quickjs wasm case)
      const piCode = readFileSync(join(isolatedDist, 'pi-rpc-entry.mjs'), 'utf8');
      expect(piCode).not.toContain('quickjs-wasi/quickjs.wasm');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
