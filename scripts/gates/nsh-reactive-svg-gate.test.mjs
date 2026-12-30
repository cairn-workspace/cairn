import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const APP_SRC = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh/src');

const STATIC_DATA_FILES = new Set([
  'ui/brand-marks.ts',
  'ui/search-engine-marks.ts',
  'ui/brand-registry.ts',
  'ui/harness-icons.ts',
  'ui/badge-glyphs.ts',
]);

const ALLOWED_SVG_URI_FUNCTIONS = {
  'ui/icons.tsx': new Set([
    'svgUri',
    'Icon',
    'resolveIconRender',
    'NoticeSeal',
    'SendArrow',
    'ComposerMark',
    'DocumentShape',
    'CairnMark',
  ]),
  'ui/loading.tsx': new Set(['spinnerUri']),
  'ui/primitives.tsx': new Set(['treeConnectorUri']),
  'features/conversation/FileDropOverlay.tsx': new Set(['fanIconsUri']),
  'features/settings/ConnectSheets.tsx': new Set(['qrImage']),
};

const FORBIDDEN_REACTIVE_PATTERNS = [
  /requestAnimationFrame/,
  /\b(?:progress|percent|pct|settled|ratio)\b/,
];

function collectSources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || entry.name === 'target') return [];
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collectSources(full);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [full] : [];
  });
}

function findEnclosingFunction(source, index) {
  const before = source.slice(0, index);
  const re = /^(?:export\s+)?function\s+([A-Za-z0-9_]+)\s*\(/gm;
  let last = null;
  for (const match of before.matchAll(re)) {
    last = { name: match[1], start: match.index };
  }
  return last;
}

function extractBlockBody(source, startIndex) {
  const open = source.indexOf('{', startIndex);
  if (open === -1) return source.slice(startIndex);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(startIndex, i + 1);
    }
  }
  return source.slice(startIndex);
}

test('reactive progress and animation components do not rebuild svg data URIs', () => {
  const hits = [];
  for (const file of collectSources(APP_SRC)) {
    const rel = relative(APP_SRC, file).replaceAll('\\', '/');
    if (STATIC_DATA_FILES.has(rel)) continue;
    const source = readFileSync(file, 'utf8');
    const seen = new Set();
    const re = /data:image\/svg\+xml|\bsvgUri\s*\(/g;
    for (const match of source.matchAll(re)) {
      if (source.slice(Math.max(0, match.index - 20), match.index).includes('function ')) continue;
      const fn = findEnclosingFunction(source, match.index);
      const fnName = fn?.name ?? '<module>';
      const key = `${rel}:${fnName}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const allowed = ALLOWED_SVG_URI_FUNCTIONS[rel];
      if (!allowed?.has(fnName)) {
        hits.push(`${key} uses svg data URI outside static allowlist`);
        continue;
      }

      if (fn) {
        const body = extractBlockBody(source, fn.start);
        for (const pattern of FORBIDDEN_REACTIVE_PATTERNS) {
          if (pattern.test(body)) {
            hits.push(`${key} mixes svg data URI with reactive pattern ${pattern}`);
          }
        }
      }
    }
  }

  assert.deepEqual(hits, []);
});
