import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ALLOWED = new Set([
  'packages/shared/src/node/node-exec-path.ts',
  'apps/server/src/services/system/server-version.ts',
]);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return /\.(ts|tsx|mjs)$/.test(entry.name) ? [path] : [];
  });
}

it('runner and server code spawns node through nodeExecPath, never process.execPath', () => {
  const roots = ['apps', 'packages'].flatMap((top) =>
    readdirSync(join(repo, top)).map((name) => join(repo, top, name, 'src')),
  );
  const offenders = roots
    .flatMap((root) => {
      try {
        return sources(root);
      } catch {
        return [];
      }
    })
    .map((file) => relative(repo, file))
    .filter((file) => !ALLOWED.has(file) && !file.includes('.test.'))
    .filter((file) => /process\.execPath/.test(readFileSync(join(repo, file), 'utf8')));
  expect(offenders).toEqual([]);
});
