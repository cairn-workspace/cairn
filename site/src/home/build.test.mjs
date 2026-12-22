import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const SITE_ROOT = resolve(import.meta.dirname, '../..');
const REPO_ROOT = resolve(SITE_ROOT, '..');
const SOURCE_EXTENSIONS = /\.(?:astro|css|html|js|jsx|mjs|ts|tsx)$/;

function walkSiteSources(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.astro') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSiteSources(full, out);
    } else if (SOURCE_EXTENSIONS.test(entry.name) && !entry.name.endsWith('.test.mjs')) {
      out.push(full);
    }
  }
  return out;
}

test('site/src has zero references to apps/web or @cairn/web', () => {
  const offenders = [];
  for (const file of walkSiteSources(join(SITE_ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    if (/(?:apps\/web|@cairn\/web)/.test(text)) {
      offenders.push(relative(REPO_ROOT, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test('Mark.astro and Home.astro consume shared packages/shared sources', () => {
  const markAstro = readFileSync(join(SITE_ROOT, 'src/components/Mark.astro'), 'utf8');
  assert.match(markAstro, /packages\/shared\/src\/brand-mark/);

  const homeAstro = readFileSync(join(SITE_ROOT, 'src/components/Home.astro'), 'utf8');
  assert.match(homeAstro, /packages\/shared\/src\/styles\/tokens\.css\?raw/);
});

test('changing the system motion preference restarts the visible homepage animations', () => {
  const script = readFileSync(join(SITE_ROOT, 'src/home/home.js'), 'utf8');
  const sync = script.match(/function syncMotion\(\) \{([\s\S]*?)\n\}/);
  assert.ok(sync);
  assert.match(sync[1], /\bschedule\(\)/);
  assert.match(script, /reduced\.addEventListener\('change', syncMotion\)/);
});
