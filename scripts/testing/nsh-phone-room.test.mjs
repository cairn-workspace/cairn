import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPhoneTaskMoreMenu,
  resolvePhonePanelLayout,
  resolvePhoneQuestionCardLayout,
  resolvePhoneStartPageSpacing,
  resolvePhoneTaskChrome,
} from '../../apps/nsh/src/mobile/phone-room.ts';

test('phone task page removes inline top strip and relocates account, helpers, and actions to top-bar more menu', () => {
  const chrome = resolvePhoneTaskChrome();
  assert.equal(chrome.showInlineHeaderStrip, false);
  assert.equal(chrome.topBarMoreMenu, true);

  let called = '';
  const menu = buildPhoneTaskMoreMenu({
    accounts: [
      { id: 'primary', label: 'Primary', selected: true },
      { id: 'backup', label: 'Backup', selected: false },
    ],
    helpersCount: 2,
    onSelectAccount: (id) => {
      called = `account:${id}`;
    },
    onOpenHelpers: () => {
      called = 'helpers';
    },
    onArchiveTask: () => {
      called = 'archive';
    },
  });

  assert.equal(menu[0].kind, 'submenu');
  assert.equal(menu[0].items[0].checked, true);
  menu[0].items[1].onSelect();
  assert.equal(called, 'account:backup');

  const helpersItem = menu.find((item) => item.kind === 'action' && item.id === 'helpers');
  assert.ok(helpersItem);
  helpersItem.onSelect();
  assert.equal(called, 'helpers');
});

test('start page, question card, and panels use roomier phone spacing and full-width layout', () => {
  const start = resolvePhoneStartPageSpacing();
  assert.ok(start.greetingToSuggestionGapPt >= 24);
  assert.ok(start.suggestionMinHeightPt >= 44);

  const qCard = resolvePhoneQuestionCardLayout();
  assert.ok(qCard.optionMinHeightPt >= 44);
  assert.ok(qCard.optionGapPt >= 10);
  assert.ok(qCard.cardPaddingPt >= 16);

  for (const kind of ['tasks', 'outputs', 'computers', 'browser', 'memory']) {
    const panel = resolvePhonePanelLayout(kind);
    assert.equal(panel.fullWidth, true);
    assert.equal(panel.maxWidthPt, null);
    assert.ok(panel.horizontalPaddingPt >= 16);
    assert.ok(panel.rowMinHeightPt >= 48);
  }
});
