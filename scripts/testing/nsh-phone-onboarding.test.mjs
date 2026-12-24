import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advancePhoneOnboardingStep,
  resolvePhoneOnboardingSteps,
  resolvePhoneServerConnectLayout,
} from '../../apps/nsh/src/mobile/phone-onboarding.ts';

test('iOS first-run onboarding starts with connect_computer followed by models and tools', () => {
  const steps = resolvePhoneOnboardingSteps({ hasConnectedComputer: false });
  assert.deepEqual(
    steps.map((s) => s.id),
    ['connect_computer', 'models', 'tools'],
  );
  assert.equal(steps[0].useSystemAddButton, true);

  assert.equal(advancePhoneOnboardingStep('connect_computer'), 'models');
  assert.equal(advancePhoneOnboardingStep('models'), 'tools');
  assert.equal(advancePhoneOnboardingStep('tools'), 'done');
});

test('connect-to-server page uses finger-sized fields and system buttons (>= 44pt)', () => {
  const layout = resolvePhoneServerConnectLayout();
  assert.ok(layout.inputMinHeightPt >= 44);
  assert.ok(layout.buttonMinHeightPt >= 44);
  assert.ok(layout.fieldGapPt >= 12);
  assert.equal(layout.useSystemButtons, true);
});
