import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SOURCE_EXTENSIONS = /\.(?:astro|cjs|css|html|js|jsx|mjs|mts|ts|tsx)$/;
const IGNORED_DIRS = new Set(['.astro', 'dist', 'node_modules', 'target']);
const WEB_IMPORT_SPECIFIER_RE =
  /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]*(?:apps\/web|@cairn\/web|(?:\.\.\/)+web\/)[^'"]*)['"]/g;
const WEB_PATH_LITERAL_RE =
  /['"`][^'"`\n]*(?:apps\/web\/|@cairn\/web|(?:\.\.\/)+web\/)[^'"`\n]*['"`]/g;

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (SOURCE_EXTENSIONS.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function findWebReferences(source: string): string[] {
  const matches = new Set<string>();
  for (const match of source.matchAll(WEB_IMPORT_SPECIFIER_RE)) {
    if (match[1]) matches.add(match[1]);
  }
  for (const match of source.matchAll(WEB_PATH_LITERAL_RE)) {
    if (match[0]) matches.add(match[0]);
  }
  return [...matches].sort();
}

describe('zero apps/web imports contract (#6047)', () => {
  test('detector catches apps/web, @cairn/web, and relative ../web/ references', () => {
    expect(
      findWebReferences(
        'import { openFastReconnectSse } from "../../../web/src/api/sse-reconnect";',
      ),
    ).toEqual(['"../../../web/src/api/sse-reconnect"', '../../../web/src/api/sse-reconnect']);
    expect(
      findWebReferences('import { LOBEHUB_MONO } from "../../web/src/icons/lobehub-mono.js";'),
    ).toEqual(['"../../web/src/icons/lobehub-mono.js"', '../../web/src/icons/lobehub-mono.js']);
    expect(findWebReferences('const MODS = "/tmp/apps/web/node_modules";')).toEqual([
      '"/tmp/apps/web/node_modules"',
    ]);
    expect(findWebReferences('import x from "@cairn/web";')).toEqual([
      '"@cairn/web"',
      '@cairn/web',
    ]);
    expect(
      findWebReferences(
        'import { openFastReconnectSse } from "../../../../packages/shared/src/sse-reconnect";',
      ),
    ).toEqual([]);
  });

  test.each(['apps/nsh/src', 'apps/nsh/scripts', 'site'])(
    '%s has zero imports or path references into apps/web',
    (targetDir) => {
      const files = walkSourceFiles(join(REPO_ROOT, targetDir));
      expect(files.length).toBeGreaterThan(0);
      const offenders: Array<{ file: string; refs: string[] }> = [];
      for (const file of files) {
        const refs = findWebReferences(readFileSync(file, 'utf8'));
        if (refs.length > 0) {
          offenders.push({ file: relative(REPO_ROOT, file).replaceAll('\\', '/'), refs });
        }
      }
      expect(offenders).toEqual([]);
    },
  );
});
