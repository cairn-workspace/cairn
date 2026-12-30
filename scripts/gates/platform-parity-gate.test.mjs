import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  evaluatePlatformParity,
  runPlatformParityGate,
  scanPlatformChecks,
} from './platform-parity-gate.mjs';

function makeTempWorkspace(files) {
  const dir = mkdtempSync(join(tmpdir(), 'platform-parity-gate-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('negative control: forbidden TS OS checks outside apps/nsh/src/lib/platform/ fail red', () => {
  const rootDir = makeTempWorkspace({
    'apps/nsh/src/components/BadMacOnly.tsx':
      'import { platform } from "nsh";\nexport const x = platform.os === "macos";\n',
    'apps/nsh/src/lib/bad-proc.ts': 'export const p = process.platform;\n',
    'apps/nsh/src/lib/bad-guard.ts': 'export const m = isMacDesktop();\n',
  });
  try {
    const res = evaluatePlatformParity({ rootDir, ratchet: { ts: {}, rust: {} } });
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 3);
    assert.equal(res.netDelta, 3);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('negative control: forbidden Rust OS checks outside apps/nsh/native/src/platform/ fail red', () => {
  const rootDir = makeTempWorkspace({
    'apps/nsh/native/src/bad_feature.rs':
      '#[cfg(target_os = "macos")]\npub fn only_mac() {}\npub fn flag() -> bool { cfg!(windows) }\n',
  });
  try {
    const res = evaluatePlatformParity({ rootDir, ratchet: { ts: {}, rust: {} } });
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 1);
    assert.equal(res.violations[0].current, 2);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('OS checks inside platform/ adapter boundaries pass cleanly', () => {
  const rootDir = makeTempWorkspace({
    'apps/nsh/src/lib/platform/index.ts': 'export const isMac = platform.os === "macos";\n',
    'apps/nsh/native/src/platform/mod.rs': '#[cfg(target_os = "windows")]\npub mod windows;\n',
  });
  try {
    const res = evaluatePlatformParity({ rootDir, ratchet: { ts: {}, rust: {} } });
    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
    assert.equal(res.netDelta, 0);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('monotonic ratchet rejects count increases and accepts reductions', () => {
  const rootDir = makeTempWorkspace({
    'apps/nsh/src/components/Legacy.tsx':
      'export const a = platform.os;\nexport const b = platform.os;\n',
  });
  try {
    const regressed = evaluatePlatformParity({
      rootDir,
      ratchet: { ts: { 'apps/nsh/src/components/Legacy.tsx': 1 }, rust: {} },
    });
    assert.equal(regressed.ok, false);
    assert.equal(regressed.netDelta, 1);

    const improved = evaluatePlatformParity({
      rootDir,
      ratchet: { ts: { 'apps/nsh/src/components/Legacy.tsx': 3 }, rust: {} },
    });
    assert.equal(improved.ok, true);
    assert.equal(improved.netDelta, -1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('live repository satisfies platform-parity-gate ratchet', () => {
  const logs = [];
  const errors = [];
  const outcome = runPlatformParityGate({
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
  });
  assert.equal(outcome.ok, true, errors.join('\n'));
  assert.equal(outcome.code, 0);
});

test('non-UI api/, lib/, and store/ modules have zero forbidden TS OS checks outside lib/platform/', () => {
  const { ts } = scanPlatformChecks();
  const offenders = Object.keys(ts).filter(
    (rel) =>
      rel.startsWith('apps/nsh/src/api/') ||
      rel.startsWith('apps/nsh/src/lib/') ||
      rel.startsWith('apps/nsh/src/store/'),
  );
  assert.deepEqual(offenders, []);
});

test('all apps/nsh/src modules have zero forbidden TS OS checks outside lib/platform/', () => {
  const { ts } = scanPlatformChecks();
  assert.deepEqual(Object.keys(ts), []);
});
