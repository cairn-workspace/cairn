import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';

const WEB = join(import.meta.dirname, '..');
const SRC = join(WEB, 'src');
const OWNER = join('src', 'nav', 'app-nav.ts');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const sources = walk(SRC)
  .filter((path) => /\.tsx?$/.test(path))
  .map((path) => ({ path: relative(WEB, path), text: readFileSync(path, 'utf8') }))
  .filter(({ path }) => path !== OWNER);

function hits(pattern: RegExp): string[] {
  return sources.flatMap(({ path, text }) =>
    [...text.matchAll(pattern)].map((match) => `${path}: ${match[0].replace(/\s+/g, ' ')}`),
  );
}
test('no code builds a navigation target from the current URL outside src/nav/app-nav.ts', () => {
  const inlineTargets = hits(/\bnavigate\(\s*\{|\bto=\{\{/g);
  expect(inlineTargets, 'a target is an app-nav result or a plain path, never an inline object').toEqual([]);

  const forwardedSearch = hits(
    /[`'"]\/app[^`'"\n]*\$\{[^}]*(?:\.search|\bsearch|[sS]earchParams|\bparams)\b[^}]*\}/g,
  );
  expect(forwardedSearch, 'an href is built from a search string').toEqual([]);

  const globalCarryLists = hits(/\[\s*'scenario'\s*,\s*'sim'\s*\]/g);
  expect(globalCarryLists, 'the global params are GLOBAL_PARAMS').toEqual([]);
});

test('the guard patterns still catch the shapes that leaked before', () => {
  const leaks = [
    "navigate({ pathname: '/app/settings', search: location.search })",
    'navigate({ pathname, search })',
    '<Link to={{ search }}>',
    'navigate(`/app?${params}`)',
    "const keep = ['scenario', 'sim'];",
  ];
  const patterns = [
    /\bnavigate\(\s*\{|\bto=\{\{/,
    /[`'"]\/app[^`'"\n]*\$\{[^}]*\bparams\b[^}]*\}/,
    /\[\s*'scenario'\s*,\s*'sim'\s*\]/,
  ];
  for (const leak of leaks) expect(patterns.some((p) => p.test(leak)), leak).toBe(true);
});
