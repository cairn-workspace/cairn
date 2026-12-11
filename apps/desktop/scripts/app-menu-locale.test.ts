import type { Menu, MenuItemConstructorOptions } from 'electron';
import { expect, test } from 'vitest';
import { appMenuTemplate, localizeApplicationMenu } from '../src/app-menu.js';

const update = { check: () => {}, install: () => {} };
const page = {
  send: () => {},
  back: () => {},
  forward: () => {},
  reload: () => {},
  forceReload: () => {},
};

function flatten(entries: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return entries.flatMap((item) =>
    item.type === 'separator'
      ? []
      : [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])],
  );
}

function menuOf(
  entries: Array<{
    role?: string | null;
    label?: string;
    submenu?: Array<{ role?: string | null; label?: string }>;
  }>,
): Menu {
  return {
    items: entries.map((entry) => ({
      role: entry.role ?? null,
      label: entry.label,
      submenu:
        entry.submenu === undefined
          ? undefined
          : {
              items: entry.submenu.map((item) => ({
                role: item.role ?? null,
                label: item.label,
                submenu: undefined,
              })),
            },
    })),
  } as unknown as Menu;
}

test('every Chinese application-menu item has an explicit label', () => {
  const template = appMenuTemplate({ status: 'idle' }, update, page, 'zh');
  expect(template.map((item) => item.label)).toEqual([
    'Cairn',
    '文件',
    '编辑',
    '视图',
    '历史记录',
    '窗口',
  ]);

  const all = flatten(template);
  for (const item of all) {
    expect(item.label, `role ${String(item.role)} has no label`).toBeTruthy();
  }
  const byRole = new Map(all.flatMap((item) => (item.role ? [[item.role, item.label]] : [])));
  expect(byRole.get('windowMenu')).toBe('窗口');
  expect(byRole.get('about')).toBe('关于 Cairn');
  expect(byRole.get('services')).toBe('服务');
  expect(byRole.get('hide')).toBe('隐藏 Cairn');
  expect(byRole.get('hideOthers')).toBe('隐藏其他');
  expect(byRole.get('unhide')).toBe('全部显示');
  expect(byRole.get('quit')).toBe('退出 Cairn');
  expect(byRole.get('close')).toBe('关闭');
  expect(byRole.get('undo')).toBe('撤销');
  expect(byRole.get('redo')).toBe('重做');
  expect(byRole.get('cut')).toBe('剪切');
  expect(byRole.get('copy')).toBe('拷贝');
  expect(byRole.get('paste')).toBe('粘贴');
  expect(byRole.get('pasteAndMatchStyle')).toBe('粘贴并匹配样式');
  expect(byRole.get('delete')).toBe('删除');
  expect(byRole.get('selectAll')).toBe('全选');
  expect(byRole.get('toggleDevTools')).toBe('切换开发者工具');
  expect(byRole.get('resetZoom')).toBe('实际大小');
  expect(byRole.get('zoomIn')).toBe('放大');
  expect(byRole.get('zoomOut')).toBe('缩小');
  expect(byRole.get('togglefullscreen')).toBe('进入全屏幕');

  const rendered = all.map((item) => item.label).join('|');
  for (const english of ['Window', 'Minimize', 'Close', 'Undo', 'Settings…']) {
    expect(rendered, `the Chinese menu still carries ${english}`).not.toContain(english);
  }
});

test('the built Window submenu is relabeled without touching window titles or role-less items', () => {
  const menu = menuOf([
    {
      role: 'windowmenu',
      label: 'Window',
      submenu: [
        { role: 'minimize', label: 'Minimize' },
        { role: 'zoom', label: 'Zoom' },
        { role: 'front', label: 'Bring All to Front' },
        { role: 'close', label: 'Close' },
        { label: 'Cairn' },
        { label: 'Release notes.md' },
      ],
    },
  ]);
  localizeApplicationMenu(menu, 'zh');
  expect(menu.items[0].label).toBe('窗口');
  expect(menu.items[0].submenu?.items.map((item) => item.label)).toEqual([
    '最小化',
    '缩放',
    '前置全部窗口',
    '关闭',
    'Cairn',
    'Release notes.md',
  ]);
});

test('an English app keeps English labels, so a running language change rebuilds both kinds', () => {
  const menu = menuOf([
    {
      role: 'windowmenu',
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'front', label: '前置全部窗口' },
      ],
    },
  ]);
  localizeApplicationMenu(menu, 'en');
  expect(menu.items[0].label).toBe('Window');
  expect(menu.items[0].submenu?.items.map((item) => item.label)).toEqual([
    'Minimize',
    'Bring All to Front',
  ]);
});
