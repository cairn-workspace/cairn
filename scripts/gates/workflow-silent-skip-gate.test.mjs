import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  runWorkflowSilentSkipGate,
  scanWorkflowForSilentSkips,
} from './workflow-silent-skip-gate.mjs';

test('flags legacy nsh-ios.yml silent exit 0 and unguarded command -v skip', () => {
  const legacyWorkflow = [
    'steps:',
    '  - name: Build iOS simulator package and run Phone.test.tsx',
    '    run: |',
    '      if ! command -v nsh >/dev/null 2>&1; then',
    '        echo "nsh CLI not preinstalled on runner; skipping native simulator build"',
    '        exit 0',
    '      fi',
    '      nsh package apps/nsh --target ios-simulator',
    '  - name: Assemble IPA',
    '    run: |',
    '      if command -v nsh >/dev/null 2>&1; then',
    '        nsh package apps/nsh --target ios-simulator',
    '      fi',
  ].join('\n');

  const violations = scanWorkflowForSilentSkips('.github/workflows/nsh-ios.yml', legacyWorkflow);
  assert.equal(violations.length, 2);
  assert.equal(violations[0].rule, 'silent-cli-exit-zero');
  assert.equal(violations[0].cli, 'nsh');
  assert.equal(violations[1].rule, 'silent-cli-guard-no-else');
  assert.equal(violations[1].cli, 'nsh');
});

test('allows loud failure when CLI is missing and legitimate non-skip command checks', () => {
  const validWorkflow = [
    'steps:',
    '  - name: Verify nsh is installed',
    '    run: |',
    '      if ! command -v nsh >/dev/null 2>&1; then',
    '        echo "::error::nsh CLI is missing after install-nsh.mjs"',
    '        exit 1',
    '      fi',
    '      nsh package apps/nsh --target ios-simulator',
    '  - name: Choose compressor',
    '    run: |',
    '      if command -v pigz >/dev/null 2>&1; then',
    '        compress="pigz -6"',
    '      else',
    '        compress="gzip -6"',
    '      fi',
    '  - name: Skip optional mirror when secrets absent',
    '    run: |',
    '      if [ -z "$R2_BUCKET" ]; then',
    '        echo "skipping R2 upload"',
    '        exit 0',
    '      fi',
  ].join('\n');

  const violations = scanWorkflowForSilentSkips('.github/workflows/clean.yml', validWorkflow);
  assert.deepEqual(violations, []);
});

test('runWorkflowSilentSkipGate scans .github/workflows in a repo directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-wf-skip-gate-'));
  try {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(
      join(dir, '.github/workflows/ok.yml'),
      'steps:\n  - run: |\n      command -v nsh >/dev/null 2>&1 || exit 1\n      nsh check\n',
    );
    const clean = runWorkflowSilentSkipGate(dir);
    assert.equal(clean.ok, true);
    assert.equal(clean.checkedFiles, 1);

    writeFileSync(
      join(dir, '.github/workflows/bad.yml'),
      'steps:\n  - run: |\n      if ! command -v vitest >/dev/null 2>&1; then\n        exit 0\n      fi\n',
    );
    const dirty = runWorkflowSilentSkipGate(dir);
    assert.equal(dirty.ok, false);
    assert.equal(dirty.violations.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
