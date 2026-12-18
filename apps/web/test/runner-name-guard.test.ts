import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';

const WEB = join(import.meta.dirname, '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const sources = walk(join(WEB, 'src'))
  .filter((path) => /\.tsx?$/.test(path) && !path.includes('/fixtures/'))
  .map((path) => ({ path: relative(WEB, path), text: readFileSync(path, 'utf8') }));

function filesMatching(pattern: RegExp, allowed: readonly string[]): string[] {
  return sources
    .filter(({ path, text }) => pattern.test(text) && !allowed.includes(path))
    .map(({ path }) => path);
}

test('only the machine view derives a runner display name from computerName, owner name and hostname', () => {
  expect(filesMatching(/machine-display-name|\bmachineDisplayName\b/, ['src/api/machine-view.ts'])).toEqual([]);
  expect(filesMatching(/capabilities\??\.computerName/, ['src/api/machine-view.ts'])).toEqual([]);
});

test('the registered name and the raw hostname are read only where a key or a diagnostic needs them', () => {
  expect(
    filesMatching(/\.registeredName\b/, [
      'src/api/mappers-resources.ts',
      'src/board/machines-panel.tsx',
      'src/resources/machines-page.tsx',
    ]),
  ).toEqual([]);
  expect(
    filesMatching(/\bmachine\??\.hostname\b|\bm\??\.hostname\b|capabilities\??\.hostname/, [
      'src/resources/machine-detail-view.tsx',
      'src/api/mappers-resources.ts',
    ]),
  ).toEqual([]);
});
