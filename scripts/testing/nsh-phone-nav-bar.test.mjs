import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditPhoneBarConsistency,
  buildPhoneNavBarConfig,
  PHONE_BAR_BUTTON_SIZE_PT,
  resolvePhoneProjectHeaderLayout,
} from '../../apps/nsh/src/mobile/phone-nav-bar.ts';

test('normalizes every phone page bar to one title, one back action, and 44pt native right buttons', () => {
  assert.equal(PHONE_BAR_BUTTON_SIZE_PT, 44);
  const pages = [
    'machines',
    'automations',
    'skills',
    'git',
    'apps',
    'web_search',
    'chat_apps',
    'remote',
    'secrets',
  ];

  const bars = pages.map((pageId) =>
    buildPhoneNavBarConfig({
      pageId,
      title: pageId,
      canGoBack: true,
      rightActions: [{ id: 'add', label: 'Add', sfSymbol: 'plus' }],
    }),
  );

  for (const bar of bars) {
    assert.equal(bar.showInlinePageTitle, false);
    assert.equal(bar.showInlineBackLink, false);
    assert.equal(bar.headerRightItems[0].widthPt, 44);
    assert.equal(bar.headerRightItems[0].heightPt, 44);
    assert.equal(bar.headerRightItems[0].useNativeBarItem, true);
  }
  assert.deepEqual(auditPhoneBarConsistency(bars), []);
});

test('auditor catches undersized right-bar buttons or duplicate title/back chrome', () => {
  const issues = auditPhoneBarConsistency([
    {
      pageId: 'machines',
      title: 'Machines',
      canGoBack: true,
      showInlinePageTitle: true,
      showInlineBackLink: true,
      headerRightItems: [
        { id: 'refresh', label: 'Refresh', widthPt: 28, heightPt: 28, useNativeBarItem: false },
      ],
    },
  ]);

  assert.equal(issues.length, 3);
  assert.ok(issues.some((i) => i.code === 'duplicate_title'));
  assert.ok(issues.some((i) => i.code === 'duplicate_back'));
  assert.ok(issues.some((i) => i.code === 'undersized_bar_button'));
});

test('lays out project name and icon cleanly for the phone without duplicate chrome', () => {
  const header = resolvePhoneProjectHeaderLayout({ name: 'Cairn Workspace', icon: 'folder' });
  assert.equal(header.iconSizePt, 28);
  assert.equal(header.maxTitleLines, 1);
  assert.equal(header.showDuplicateBackLink, false);
  assert.equal(header.title, 'Cairn Workspace');
});
