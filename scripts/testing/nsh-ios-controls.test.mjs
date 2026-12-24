import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildIosHeaderBarItem,
  buildIosSelectMenuItems,
  resolveIosControlBackend,
  resolveIosSheetPresentation,
  toDeclarativeIosMenuItems,
} from '../../apps/nsh/src/mobile/ios-controls.ts';

test('converts imperative menu items to declarative UIMenu items with collapsed separators and submenus', () => {
  let called = '';
  const items = toDeclarativeIosMenuItems([
    { type: 'separator' },
    null,
    false,
    {
      label: 'Rename',
      sfSymbol: 'pencil',
      onSelect: () => {
        called = 'rename';
      },
    },
    { type: 'separator' },
    { type: 'separator' },
    {
      label: 'Move to',
      submenu: [
        {
          label: 'Project A',
          checked: true,
          onSelect: () => {
            called = 'a';
          },
        },
        undefined,
        { label: 'Project B', disabled: true },
      ],
    },
    {
      label: 'Delete',
      destructive: true,
      onSelect: () => {
        called = 'delete';
      },
    },
    { type: 'separator' },
  ]);

  assert.equal(items.length, 4);
  assert.equal(items[0].kind, 'action');
  assert.equal(items[0].sfSymbol, 'pencil');
  assert.equal(items[1].kind, 'separator');
  assert.equal(items[2].kind, 'submenu');
  assert.equal(items[2].items.length, 2);
  assert.equal(items[2].items[0].checked, true);
  assert.equal(items[3].destructive, true);

  items[0].onSelect?.();
  assert.equal(called, 'rename');
});

test('builds declarative UIMenu select items with checked state for account and voice pickers', () => {
  let picked = null;
  const items = buildIosSelectMenuItems({
    options: [
      { value: 'primary', label: 'Primary Account', subtitle: 'u/0' },
      { value: 'backup', label: 'Backup Account', subtitle: 'u/3' },
    ],
    selectedValue: 'backup',
    onSelect: (v) => {
      picked = v;
    },
  });

  assert.equal(items.length, 2);
  assert.equal(items[0].checked, false);
  assert.equal(items[1].checked, true);
  assert.equal(items[1].subtitle, 'u/3');
  items[0].onSelect?.();
  assert.equal(picked, 'primary');
});

test('builds NavPage header bar items and system pageSheet presentations with detents', () => {
  const barBtn = buildIosHeaderBarItem({
    id: 'more',
    title: 'More',
    sfSymbol: 'ellipsis.circle',
    menuItems: [{ label: 'Refresh' }],
  });
  assert.equal(barBtn.sfSymbol, 'ellipsis.circle');
  assert.equal(barBtn.menu?.length, 1);

  assert.deepEqual(resolveIosSheetPresentation('picker'), {
    presentation: 'pageSheet',
    detents: ['medium', 'large'],
    grabberVisible: true,
    useSystemAnimation: true,
  });
  assert.deepEqual(resolveIosSheetPresentation('form'), {
    presentation: 'pageSheet',
    detents: ['large'],
    grabberVisible: true,
    useSystemAnimation: true,
  });
});

test('maps iOS controls to system UIKit primitives with system motion enabled', () => {
  const ios = resolveIosControlBackend('ios');
  assert.equal(ios.menu, 'UIMenu');
  assert.equal(ios.contextMenu, 'UIContextMenuInteraction');
  assert.equal(ios.select, 'UIMenu');
  assert.equal(ios.switch, 'UISwitch');
  assert.equal(ios.sheet, 'UISheetPresentationController');
  assert.equal(ios.useSystemMotion, true);
});
