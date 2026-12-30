import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkNshUiSsot } from './nsh-ui-ssot-gate.mjs';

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
      const result = checkNshUiSsot(root, {}, {});
      assert.equal(result.ok, false);
      assert.equal(result.violations.length, 1);
      assert.equal(result.violations[0].file, 'apps/nsh/src/components/ImSection.tsx');
      assert.equal(result.violations[0].count, 2);
      assert.equal(result.violations[0].allowed, 0);
    },
  );
});

test('negative control: rejects PR #8421 raw InlineError and conditional <If> error mounts (#8444)', () => {
  withTempRepo(
    {
      'apps/nsh/src/features/tasks/PhoneMake.mobile.tsx': [
        'import { InlineError } from "../../ui/feedback";',
        'export function PhoneMake({ shareError }: { shareError: () => string | null }) {',
        '  return (',
        '    <If when={shareError()}>',
        '      {(msg) => <InlineError testID="phone-make-error" message={msg()} />}',
        '    </If>',
        '  );',
        '}',
      ].join('\n'),
    },
    (root) => {
      const result = checkNshUiSsot(root, {}, {});
      assert.equal(result.ok, false);
      assert.equal(
        result.zeroToleranceViolations.some((v) => v.rule === 'raw-inline-error'),
        true,
      );
      assert.equal(
        result.zeroToleranceViolations.some((v) => v.rule === 'conditional-error-mount'),
        true,
      );
    },
  );
});

test('negative control: rejects conditional <If> or ternary wrapping InlineErrorSlot / InlineActionFeedback (#8444)', () => {
  withTempRepo(
    {
      'apps/nsh/src/features/settings/CardA.tsx': [
        'import { InlineErrorSlot } from "../../ui/feedback";',
        'export const CardA = ({ err }: { err: string | null }) => (',
        '  <If when={Boolean(err)}><InlineErrorSlot message={err} /></If>',
        ');',
      ].join('\n'),
      'apps/nsh/src/features/settings/CardB.tsx': [
        'import { InlineActionFeedback } from "../../ui/feedback";',
        'export const CardB = ({ err }: { err: string | null }) => (',
        '  err ? <InlineActionFeedback pending={false} error={err} /> : null',
        ');',
      ].join('\n'),
    },
    (root) => {
      const result = checkNshUiSsot(root, {}, {});
      assert.equal(result.ok, false);
      const conditional = result.zeroToleranceViolations.filter(
        (v) => v.rule === 'conditional-error-mount',
      );
      assert.equal(conditional.length, 2);
    },
  );
});

test('negative control: rejects new ad-hoc animateLayout() / createMotion() calls outside ui/ (#8444)', () => {
  withTempRepo(
    {
      'apps/nsh/src/features/settings/NewPanel.tsx': [
        'import { createMotion } from "nsh";',
        'import { animateLayout } from "../../lib/animate-layout";',
        'export function NewPanel() {',
        '  const m = createMotion();',
        '  animateLayout("ease");',
        '  return m;',
        '}',
      ].join('\n'),
    },
    (root) => {
      const result = checkNshUiSsot(root, {}, {});
      assert.equal(result.ok, false);
      assert.equal(result.motionViolations.length, 1);
      assert.equal(result.motionViolations[0].file, 'apps/nsh/src/features/settings/NewPanel.tsx');
      assert.equal(result.motionViolations[0].count, 2);
    },
  );
});

test('negative control: rejects removed LoadErrorState import or tag (#8444)', () => {
  withTempRepo(
    {
      'apps/nsh/src/features/settings/OldSection.tsx': [
        'import { LoadErrorState } from "../../ui/feedback";',
        'export const OldSection = ({ err }: { err: string | null }) => (',
        '  <If when={Boolean(err)}><LoadErrorState message={err ?? ""} /></If>',
        ');',
      ].join('\n'),
    },
    (root) => {
      const result = checkNshUiSsot(root, {}, {});
      assert.equal(result.ok, false);
      assert.equal(
        result.zeroToleranceViolations.filter((v) => v.rule === 'raw-inline-error').length,
        2,
      );
    },
  );
});

test('positive control: passes when using direct InlineErrorSlot without <If> bypass', () => {
  withTempRepo(
    {
      'apps/nsh/src/features/settings/ImSection.tsx': [
        'import { InlineErrorSlot } from "../../ui/feedback";',
        'export function ImSection({ error }: { error: string | null }) {',
        '  return (',
        '    <>',
        '      <If when={true}><Text>unrelated</Text></If>',
        '      <InlineErrorSlot message={error} />',
        '    </>',
        '  );',
        '}',
      ].join('\n'),
    },
    (root) => {
      const result = checkNshUiSsot(root, {}, {});
      assert.equal(result.ok, true);
      assert.equal(result.violations.length, 0);
      assert.equal(result.zeroToleranceViolations.length, 0);
      assert.equal(result.motionViolations.length, 0);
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
      assert.equal(checkNshUiSsot(root, { 'apps/nsh/src/mobile/PhoneBanner.tsx': 1 }, {}).ok, true);
      writeFileSync(
        join(root, 'apps/nsh/src/mobile/PhoneBanner.tsx'),
        [
          'export function PhoneBanner() {',
          '  return <div role="alert" className="bg-status-error-soft">New</div>;',
          '}',
        ].join('\n'),
        'utf8',
      );
      const res = checkNshUiSsot(root, { 'apps/nsh/src/mobile/PhoneBanner.tsx': 1 }, {});
      assert.equal(res.ok, false);
      assert.equal(res.violations[0].count, 2);
      assert.equal(res.violations[0].allowed, 1);
    },
  );
});

test('exempts shared primitives inside apps/nsh/src/ui/ and test files', () => {
  withTempRepo(
    {
      'apps/nsh/src/ui/feedback.tsx':
        'export const InlineError = () => <div role="alert" className="bg-status-error-soft" />;',
      'apps/nsh/src/components/Sample.test.tsx':
        'export const fixture = () => <div role="alert" className="bg-status-error-soft" />;',
    },
    (root) => {
      const result = checkNshUiSsot(root, {}, {});
      assert.equal(result.ok, true);
      assert.deepEqual(result.counts, {});
      assert.deepEqual(result.zeroToleranceViolations, []);
      assert.deepEqual(result.motionViolations, []);
    },
  );
});
