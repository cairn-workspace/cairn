import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveNewProjectPhoneSheetLayout,
  resolveNewSecretPhoneSheetLayout,
  resolvePhoneFormSheetConfig,
} from '../../apps/nsh/src/mobile/phone-form-sheet.ts';

test('new project uses system pageSheet with Cancel/Create on top and large centered icon', () => {
  const sheet = resolveNewProjectPhoneSheetLayout({ canCreate: true, creating: false });
  assert.equal(sheet.presentation, 'pageSheet');
  assert.equal(sheet.title, 'New Project');
  assert.equal(sheet.topLeft.label, 'Cancel');
  assert.equal(sheet.topRight.label, 'Create');
  assert.equal(sheet.topRight.disabled, false);
  assert.equal(sheet.showFooterButtons, false);
  assert.equal(sheet.iconCentered, true);
  assert.ok(sheet.iconSizePt >= 64);
});

test('new secret uses system pageSheet with Cancel on left and Save on right', () => {
  const sheet = resolveNewSecretPhoneSheetLayout({ canSave: false, saving: false });
  assert.equal(sheet.presentation, 'pageSheet');
  assert.equal(sheet.title, 'New Secret');
  assert.equal(sheet.topLeft.label, 'Cancel');
  assert.equal(sheet.topRight.label, 'Save');
  assert.equal(sheet.topRight.disabled, true);
  assert.equal(sheet.showFooterButtons, false);
});

test('generic FormSheet on phone shares the same top Cancel/Confirm bar and disables while submitting', () => {
  const sheet = resolvePhoneFormSheetConfig({
    title: 'Connect Machine',
    confirmLabel: 'Connect',
    canSubmit: true,
    submitting: true,
  });
  assert.equal(sheet.presentation, 'pageSheet');
  assert.deepEqual(sheet.detents, ['large']);
  assert.equal(sheet.topLeft.label, 'Cancel');
  assert.equal(sheet.topRight.label, 'Connect');
  assert.equal(sheet.topRight.disabled, true);
  assert.equal(sheet.showFooterButtons, false);
});
