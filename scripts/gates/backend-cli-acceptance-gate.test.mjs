import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');
const ACCEPTANCE_DIR = 'scripts/ops/verify';
const ALLOWED_FILES = new Set(['scripts/ops/verify/agent-soak-plant-and-catch.mjs']);
const ALLOWED_READINESS_PATHS = new Map([
  ['scripts/ops/verify/gate2-real-run.mjs', new Set(['/api/health'])],
  ['scripts/ops/verify/fresh-machine-onboarding-smoke.mjs', new Set(['/api/user/me'])],
]);

const RAW_CURL_API_RE = /\bcurl\b[^\n;|&]*\/api\/[A-Za-z0-9_./:${}-]*/g;
const RAW_FETCH_API_RE = /\bfetch\s*\([^)\n]*\/api\/([A-Za-z0-9_./:${}-]*)/g;

function walkAcceptanceScripts(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAcceptanceScripts(abs, out);
      continue;
    }
    if (!/\.(?:mjs|cjs|js|ts|mts|sh)$/.test(entry.name)) continue;
    if (/\.test\./.test(entry.name)) continue;
    out.push(abs);
  }
  return out.sort();
}

export function checkBackendCliAcceptance(rootDir = ROOT) {
  const violations = [];
  const baseDir = join(rootDir, ACCEPTANCE_DIR);
  for (const abs of walkAcceptanceScripts(baseDir)) {
    const rel = relative(rootDir, abs).replaceAll('\\', '/');
    if (ALLOWED_FILES.has(rel)) continue;
    const allowedPaths = ALLOWED_READINESS_PATHS.get(rel);
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      for (const match of line.matchAll(RAW_CURL_API_RE)) {
        violations.push(`${rel}:${i + 1} raw curl /api/ bypass: ${match[0].trim()}`);
      }
      for (const match of line.matchAll(RAW_FETCH_API_RE)) {
        const apiPath = `/api/${match[1] ?? ''}`;
        if (allowedPaths?.has(apiPath)) continue;
        violations.push(`${rel}:${i + 1} raw fetch /api/ bypass: ${apiPath}`);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

test('checkBackendCliAcceptance rejects raw curl and fetch /api/ calls in backend acceptance fixtures', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'backend-cli-acc-neg-'));
  try {
    const dir = join(tmp, ACCEPTANCE_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'curl-bypass.sh'),
      '#!/usr/bin/env bash\ncurl -fsS http://127.0.0.1:8785/api/teams/1/settings\n',
    );
    const baseRef = ['$', '{base}'].join('');
    const originRef = ['$', '{origin}'].join('');
    writeFileSync(
      join(dir, 'fetch-bypass.mjs'),
      `await fetch(\`${baseRef}/api/todos\`, { method: 'POST' });\n`,
    );
    writeFileSync(
      join(dir, 'fetch-abs-bypass.mjs'),
      'await fetch("http://localhost:8785/api/projects/1/todos");\n',
    );
    writeFileSync(
      join(dir, 'gate2-real-run.mjs'),
      [
        `await fetch(\`${originRef}/api/health\`);`,
        `await fetch(\`${originRef}/api/teams/1/settings\`, { method: "PATCH" });`,
      ].join('\n'),
    );

    const res = checkBackendCliAcceptance(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.includes('curl-bypass.sh:2')));
    assert.ok(res.violations.some((v) => v.includes('fetch-bypass.mjs:1')));
    assert.ok(res.violations.some((v) => v.includes('fetch-abs-bypass.mjs:1')));
    assert.ok(res.violations.some((v) => v.includes('gate2-real-run.mjs:2')));
    assert.equal(
      res.violations.some((v) => v.includes('gate2-real-run.mjs:1')),
      false,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkBackendCliAcceptance accepts clean cairn CLI acceptance fixture', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'backend-cli-acc-pos-'));
  try {
    const dir = join(tmp, ACCEPTANCE_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'cli-only-check.mjs'),
      "import { execFileSync } from 'node:child_process';\nexecFileSync('cairn', ['todo', 'list']);\n",
    );

    const res = checkBackendCliAcceptance(tmp);
    assert.equal(res.ok, true);
    assert.deepEqual(res.violations, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkBackendCliAcceptance passes on current repository', () => {
  const res = checkBackendCliAcceptance(ROOT);
  assert.equal(res.ok, true, res.violations.join('\n'));
});
