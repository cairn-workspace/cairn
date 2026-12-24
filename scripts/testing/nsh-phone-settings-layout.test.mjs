import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPhoneModelsAccountRows,
  resolvePairedDeviceIconName,
  resolvePhoneMachineRuntimeRow,
  resolvePhoneVoiceSelectControl,
} from '../../apps/nsh/src/mobile/phone-settings-layout.ts';

test('models & accounts renders first-level native list without stray unsigned placeholder line', () => {
  const rows = buildPhoneModelsAccountRows([
    { id: 'anthropic', name: 'Anthropic', signedInCount: 1, modelCount: 4 },
    { id: 'openai', name: 'OpenAI', signedInCount: 0, modelCount: 2 },
  ]);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].level, 1);
  assert.ok(rows[0].rowMinHeightPt >= 48);
  assert.ok(rows[0].titleFontPx >= 15);
  assert.equal(rows[0].showStrayUnsignedLine, false);
  assert.equal(rows[1].showStrayUnsignedLine, false);
  assert.equal(rows[1].detailLabel, '未登录');
});

test('machines runtime rows adapt buttons to 44pt and stack on narrow phones', () => {
  const narrow = resolvePhoneMachineRuntimeRow(375);
  assert.ok(narrow.buttonMinHeightPt >= 44);
  assert.equal(narrow.stackActionsBelow, true);

  const wide = resolvePhoneMachineRuntimeRow(430);
  assert.ok(wide.buttonMinHeightPt >= 44);
  assert.equal(wide.stackActionsBelow, false);
});

test('voice selects use system UIMenu and remote paired devices reuse desktop icons', () => {
  const select = resolvePhoneVoiceSelectControl('install_to');
  assert.equal(select.controlKind, 'system_menu');
  assert.ok(select.minHeightPt >= 44);

  assert.equal(resolvePairedDeviceIconName('macos'), 'laptop');
  assert.equal(resolvePairedDeviceIconName('ios'), 'smartphone');
  assert.equal(resolvePairedDeviceIconName('android'), 'smartphone');
  assert.equal(resolvePairedDeviceIconName('linux'), 'server');
  assert.equal(resolvePairedDeviceIconName('windows'), 'monitor');
  assert.equal(resolvePairedDeviceIconName('unknown'), 'cpu');
});
