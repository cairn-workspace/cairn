import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../testing/test-tmpdir.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const BIOME = join(REPO_ROOT, 'node_modules/.bin/biome');

function runBiomeOnFixture(t, files) {
  const dir = makeTestTempDir('biome-plugins-');
  t.after(() => releaseTestTempDir(dir));
  copyFileSync(join(REPO_ROOT, 'biome.json'), join(dir, 'biome.json'));
  writeFileSync(join(dir, '.gitignore'), '');
  cpSync(join(REPO_ROOT, 'scripts/biome-plugins'), join(dir, 'scripts/biome-plugins'), {
    recursive: true,
  });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return spawnSync(BIOME, ['lint', '--vcs-enabled=false', ...Object.keys(files)], {
    cwd: dir,
    encoding: 'utf8',
  });
}

test('no-direct-clipboard catches navigator.clipboard and .writeText outside lib/clipboard.ts', (t) => {
  const bad = runBiomeOnFixture(t, {
    'apps/web/src/bad-clipboard.ts':
      'export const copy = (s: string) => navigator.clipboard.writeText(s);\n',
    'apps/web/src/bad-writetext.ts':
      'export const copy = (clip: Clipboard, s: string) => clip.writeText(s);\n',
  });
  assert.notEqual(bad.status, 0, bad.stdout + bad.stderr);
  assert.match(bad.stdout + bad.stderr, /bad-clipboard\.ts/);
  assert.match(bad.stdout + bad.stderr, /bad-writetext\.ts/);

  const good = runBiomeOnFixture(t, {
    'apps/web/src/lib/clipboard.ts':
      'export const copy = (s: string) => navigator.clipboard.writeText(s);\n',
  });
  assert.equal(good.status, 0, good.stdout + good.stderr);
});

test('no-direct-sonner catches sonner imports outside components/ui/toaster.tsx', (t) => {
  const bad = runBiomeOnFixture(t, {
    'apps/web/src/bad-named.ts':
      "import { toast } from 'sonner';\nexport const run = () => toast('x');\n",
    'apps/web/src/bad-side-effect.ts': "import 'sonner';\n",
    'apps/web/src/bad-dynamic.ts': "export const load = () => import('sonner');\n",
    'apps/web/src/bad-reexport.ts': "export { toast } from 'sonner';\n",
    'apps/web/src/bad-reexport-all.ts': "export * from 'sonner';\n",
  });
  assert.notEqual(bad.status, 0, bad.stdout + bad.stderr);
  assert.match(bad.stdout + bad.stderr, /bad-named\.ts/);
  assert.match(bad.stdout + bad.stderr, /bad-side-effect\.ts/);
  assert.match(bad.stdout + bad.stderr, /bad-dynamic\.ts/);
  assert.match(bad.stdout + bad.stderr, /bad-reexport\.ts/);
  assert.match(bad.stdout + bad.stderr, /bad-reexport-all\.ts/);

  const good = runBiomeOnFixture(t, {
    'apps/web/src/components/ui/toaster.tsx':
      "import { toast } from 'sonner';\nexport const run = () => toast('x');\n",
  });
  assert.equal(good.status, 0, good.stdout + good.stderr);
});
