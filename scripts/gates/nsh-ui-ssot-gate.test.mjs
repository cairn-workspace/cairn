import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkNshUiSsot, DEFAULT_BASELINE_PATH, DEFAULT_REPO_ROOT } from './nsh-ui-ssot-gate.mjs';

function withTempRepo(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'nsh-ui-ssot-gate-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(root, relPath);
      mkdirSync(join(fullPath, '..'), { recursive: true });
      writeFileSync(fullPath, content, 'utf8');
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('negative control: rejects PR #7717 hand-rolled ImSection.tsx alert banner', () => {
  withTempRepo(
    {
      'apps/nsh/src/components/ImSection.tsx': [
        'export function ImSection() {',
        '  return (',
        '    <div role="alert" className="rounded-lg bg-status-error-soft px-3 py-2">',
        '      Failed to update channel',
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
    },
    (root) => {
      const result = checkNshUiSsot(root, {});
      assert.equal(result.ok, false);
      assert.equal(result.violations.length, 1);
      assert.equal(result.violations[0].file, 'apps/nsh/src/components/ImSection.tsx');
      assert.equal(result.violations[0].count, 2);
      assert.equal(result.violations[0].allowed, 0);
    },
  );
});

test('positive control: passes when component uses shared InlineError primitive', () => {
  withTempRepo(
    {
      'apps/nsh/src/components/ImSection.tsx': [
        'import { InlineError } from "../ui/InlineError";',
        'export function ImSection({ error }: { error: string | null }) {',
        '  return error ? <InlineError message={error} /> : null;',
        '}',
      ].join('\n'),
    },
    (root) => {
      const result = checkNshUiSsot(root, {});
      assert.equal(result.ok, true);
      assert.equal(result.violations.length, 0);
    },
  );
});

test('ratchet: allows grandfathered count but fails when occurrences increase', () => {
  withTempRepo(
    {
      'apps/nsh/src/mobile/PhoneBanner.tsx': [
        'export function PhoneBanner() {',
        '  return <div role="alert">Existing</div>;',
        '}',
      ].join('\n'),
    },
    (root) => {
      assert.equal(checkNshUiSsot(root, { 'apps/nsh/src/mobile/PhoneBanner.tsx': 1 }).ok, true);
      writeFileSync(
        join(root, 'apps/nsh/src/mobile/PhoneBanner.tsx'),
        [
          'export function PhoneBanner() {',
          '  return <div role="alert" className="bg-status-error-soft">New</div>;',
          '}',
        ].join('\n'),
        'utf8',
      );
      const res = checkNshUiSsot(root, { 'apps/nsh/src/mobile/PhoneBanner.tsx': 1 });
      assert.equal(res.ok, false);
      assert.equal(res.violations[0].count, 2);
      assert.equal(res.violations[0].allowed, 1);
    },
  );
});

test('exempts shared primitives inside apps/nsh/src/ui/ and test files', () => {
  withTempRepo(
    {
      'apps/nsh/src/ui/InlineError.tsx':
        'export const InlineError = () => <div role="alert" className="bg-status-error-soft" />;',
      'apps/nsh/src/components/Sample.test.tsx':
        'export const fixture = () => <div role="alert" className="bg-status-error-soft" />;',
    },
    (root) => {
      const result = checkNshUiSsot(root, {});
      assert.equal(result.ok, true);
      assert.deepEqual(result.counts, {});
    },
  );
});

test('live repo enforces zero nsh-ui-ssot-baseline exceptions', () => {
  const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
  assert.deepEqual(baseline.files, {});
  const result = checkNshUiSsot(DEFAULT_REPO_ROOT);
  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, {});
  assert.deepEqual(result.violations, []);
});
