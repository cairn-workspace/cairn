#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
export const DEFAULT_MAX_BYTES = 500 * 1024;

export const ALLOWLIST = new Set([
  'apps/nsh/assets/macos/Assets.car',
  'apps/nsh/src/data/composio-toolkits.json',
  'eval/orchestration-bench/uv.lock',
  'packages/shared/test/__snapshots__/snapshot.test.ts.snap',
]);

export function runLargeBlobGate({
  rootDir = DEFAULT_ROOT,
  maxBytes = DEFAULT_MAX_BYTES,
  allowlist = ALLOWLIST,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const files = execFileSync('git', ['ls-files', '-z'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);

  const oversized = [];
  for (const rel of files) {
    if (allowlist.has(rel)) continue;
    const full = resolve(rootDir, rel);
    if (!existsSync(full)) continue;
    const { size } = statSync(full);
    if (size > maxBytes) oversized.push({ file: rel, size });
  }

  log(`[large-blob-gate] scanned ${files.length} tracked files (max ${maxBytes} bytes)`);
  if (oversized.length > 0) {
    error(
      [
        `[large-blob-gate] FAIL: tracked file exceeds ${maxBytes} bytes (put screenshots/videos in cairn-evidence; see docs/ops/landing.md; re-run \`node scripts/gates/large-blob-gate.mjs\`):`,
        ...oversized.map(({ file, size }) => `  - ${file}: ${size} bytes`),
      ].join('\n'),
    );
    return { exitCode: 1, oversized };
  }
  return { exitCode: 0, oversized: [] };
}

function isExecutedDirectly() {
  const entry = process.argv[1];
  if (!entry || !existsSync(entry)) return false;
  return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
}

if (isExecutedDirectly()) {
  const idx = process.argv.indexOf('--root');
  const rootDir = idx >= 0 && process.argv[idx + 1] ? resolve(process.argv[idx + 1]) : DEFAULT_ROOT;
  process.exitCode = runLargeBlobGate({ rootDir }).exitCode;
}
