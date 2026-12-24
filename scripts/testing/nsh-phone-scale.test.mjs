import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditPhoneTouchTargets,
  DESKTOP_SCALE,
  PHONE_MIN_TOUCH_TARGET_PT,
  PHONE_SCALE,
  resolveUiScale,
} from '../../apps/nsh/src/mobile/phone-scale.ts';

test('phone scale provides roomier margins, gaps, row heights, type sizes, and 44pt touch target floor', () => {
  assert.equal(PHONE_MIN_TOUCH_TARGET_PT, 44);
  assert.ok(PHONE_SCALE.pageMarginPx >= 16);
  assert.ok(PHONE_SCALE.sectionGapPx > DESKTOP_SCALE.sectionGapPx);
  assert.ok(PHONE_SCALE.rowHeightPx >= PHONE_MIN_TOUCH_TARGET_PT);
  assert.ok(PHONE_SCALE.toolbarButtonPx >= PHONE_MIN_TOUCH_TARGET_PT);
  assert.ok(PHONE_SCALE.bodyFontPx >= 15);
  assert.ok(PHONE_SCALE.bodyFontPx > DESKTOP_SCALE.bodyFontPx);

  assert.deepEqual(resolveUiScale(true), PHONE_SCALE);
  assert.deepEqual(resolveUiScale(false), DESKTOP_SCALE);
});

test('auditor flags any interactive phone control smaller than 44 x 44 pt', () => {
  const violations = auditPhoneTouchTargets([
    { pageId: 'chat', testID: 'send-btn', width: 44, height: 44 },
    { pageId: 'chat', testID: 'attach-btn', width: 28, height: 28 },
    { pageId: 'settings', testID: 'row-toggle', width: 51, height: 31 },
    { pageId: 'settings', testID: 'back-btn', width: 48, height: 44 },
  ]);

  assert.equal(violations.length, 2);
  assert.equal(violations[0].testID, 'attach-btn');
  assert.equal(violations[0].shortByWidth, 16);
  assert.equal(violations[0].shortByHeight, 16);
  assert.equal(violations[1].testID, 'row-toggle');
  assert.equal(violations[1].shortByWidth, 0);
  assert.equal(violations[1].shortByHeight, 13);
});

test('auditor passes when all interactive controls meet or exceed 44 x 44 pt', () => {
  const violations = auditPhoneTouchTargets([
    { pageId: 'machines', testID: 'add-machine', width: 44, height: 44 },
    { pageId: 'projects', testID: 'create-project', width: 120, height: 48 },
  ]);
  assert.deepEqual(violations, []);
});
