import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SOURCE_DIRS = ['../e2e', '../perf'].map((dir) => fileURLToPath(new URL(dir, import.meta.url)));
const TAIL_COLLIDES_WITH_DEV_MODULES = /\*\*\/api\//;
const ONE_SCHEME_ONLY = /[`'"]https?:\/\/\*\/api\//;

function sourcesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourcesIn(path);
    return /\.(ts|mts|mjs)$/.test(entry.name) ? [path] : [];
  });
}

describe('e2e route globs', () => {
  it('match API requests only, never the dev server modules under /src/api/', () => {
    const offenders = SOURCE_DIRS.flatMap(sourcesIn).filter((file) =>
      TAIL_COLLIDES_WITH_DEV_MODULES.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('match API requests from an https:// page as well as an http:// one', () => {
    const offenders = SOURCE_DIRS.flatMap(sourcesIn).filter((file) =>
      ONE_SCHEME_ONLY.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
