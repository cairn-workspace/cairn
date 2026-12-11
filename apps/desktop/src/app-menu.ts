import type { DesktopMenuCommand, DesktopUpdateState } from '@cairn/shared';
import type { Menu, MenuItem, MenuItemConstructorOptions } from 'electron';
import type { DesktopLocale } from './locale.js';

export interface UpdateMenuActions {
  check: () => void;
  install: () => void;
}

const LABELS = {
  zh: {
    appName: 'Cairn',
    about: '关于 Cairn',
    services: '服务',
    hide: '隐藏 Cairn',
    hideOthers: '隐藏其他',
    showAll: '全部显示',
    quit: '退出 Cairn',
    close: '关闭',
    minimize: '最小化',
    windowZoom: '缩放',
    bringAllToFront: '前置全部窗口',
    window: '窗口',
    checkingUpdates: '正在检查更新…',
    installUpdate: (version: string) => `安装更新 ${version}…`,
    restartUpdate: (version: string) => `立即更新到 ${version}`,
    downloadingUpdate: (version: string, percent: number) =>
      `正在下载更新 ${version}（${percent}%）`,
    installingUpdate: (version: string) => `正在安装更新 ${version}…`,
    checkUpdates: '检查更新…',
    changeHost: '更换主机…',
    settings: '设置…',
    file: '文件',
    newTask: '新建任务',
    edit: '编辑',
    find: '查找…',
    undo: '撤销',
    redo: '重做',
    cut: '剪切',
    copy: '拷贝',
    paste: '粘贴',
    pasteAndMatchStyle: '粘贴并匹配样式',
    delete: '删除',
    selectAll: '全选',
    view: '视图',
    reload: '重新加载',
    forceReload: '强制重新加载',
    toggleDevTools: '切换开发者工具',
    resetZoom: '实际大小',
    zoomIn: '放大',
    zoomOut: '缩小',
    enterFullScreen: '进入全屏幕',
    history: '历史记录',
    back: '后退',
    forward: '前进',
  },
  en: {
    appName: 'Cairn',
    about: 'About Cairn',
    services: 'Services',
    hide: 'Hide Cairn',
    hideOthers: 'Hide Others',
    showAll: 'Show All',
    quit: 'Quit Cairn',
    close: 'Close',
    minimize: 'Minimize',
    windowZoom: 'Zoom',
    bringAllToFront: 'Bring All to Front',
    window: 'Window',
    checkingUpdates: 'Checking for Updates…',
    installUpdate: (version: string) => `Install Update ${version}…`,
    restartUpdate: (version: string) => `Update to ${version} Now`,
    downloadingUpdate: (version: string, percent: number) =>
      `Downloading Update ${version} (${percent}%)`,
    installingUpdate: (version: string) => `Installing Update ${version}…`,
    checkUpdates: 'Check for Updates…',
    changeHost: 'Change Host…',
    settings: 'Settings…',
    file: 'File',
    newTask: 'New Task',
    edit: 'Edit',
    find: 'Find…',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    pasteAndMatchStyle: 'Paste and Match Style',
    delete: 'Delete',
    selectAll: 'Select All',
    view: 'View',
    reload: 'Reload',
    forceReload: 'Force Reload',
    toggleDevTools: 'Toggle Developer Tools',
    resetZoom: 'Actual Size',
    zoomIn: 'Zoom In',
    zoomOut: 'Zoom Out',
    enterFullScreen: 'Enter Full Screen',
    history: 'History',
    back: 'Back',
    forward: 'Forward',
  },
} as const;

type Copy = (typeof LABELS)['en'];
type LabelKey = { [K in keyof Copy]: Copy[K] extends string ? K : never }[keyof Copy];

const ROLE_LABELS = {
  windowmenu: 'window',
  about: 'about',
  services: 'services',
  hide: 'hide',
  hideothers: 'hideOthers',
  unhide: 'showAll',
  quit: 'quit',
  close: 'close',
  minimize: 'minimize',
  zoom: 'windowZoom',
  front: 'bringAllToFront',
  undo: 'undo',
  redo: 'redo',
  cut: 'cut',
  copy: 'copy',
  paste: 'paste',
  pasteandmatchstyle: 'pasteAndMatchStyle',
  delete: 'delete',
  selectall: 'selectAll',
  toggledevtools: 'toggleDevTools',
  resetzoom: 'resetZoom',
  zoomin: 'zoomIn',
  zoomout: 'zoomOut',
  togglefullscreen: 'enterFullScreen',
  reload: 'reload',
  forcereload: 'forceReload',
} as const satisfies Partial<Record<string, LabelKey>>;

export function localizeApplicationMenu(menu: Menu, locale: DesktopLocale): void {
  const copy = LABELS[locale];
  const visit = (entries: MenuItem[]): void => {
    for (const entry of entries) {
      const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : null;
      const key = role === null ? undefined : ROLE_LABELS[role as keyof typeof ROLE_LABELS];
      if (key !== undefined) entry.label = copy[key];
      if (entry.submenu !== undefined && entry.submenu !== null) visit(entry.submenu.items);
    }
  };
  visit(menu.items);
}

function updateItem(
  state: DesktopUpdateState,
  actions: UpdateMenuActions,
  locale: DesktopLocale,
): MenuItemConstructorOptions {
  const copy = LABELS[locale];
  switch (state.status) {
    case 'checking':
      return { label: copy.checkingUpdates, enabled: false };
    case 'available':
      return { label: copy.installUpdate(state.version), click: actions.install };
    case 'ready':
      return { label: copy.restartUpdate(state.version), click: actions.install };
    case 'downloading':
      return { label: copy.downloadingUpdate(state.version, state.percent), enabled: false };
    case 'installing':
    case 'restarting':
      return { label: copy.installingUpdate(state.version), enabled: false };
    default:
      return { label: copy.checkUpdates, click: actions.check };
  }
}

export interface PageMenuActions {
  send: (command: DesktopMenuCommand) => void;
  back: () => void;
  forward: () => void;
  reload?: () => void;
  forceReload?: () => void;
}

export function appMenuTemplate(
  state: DesktopUpdateState,
  actions: UpdateMenuActions,
  page: PageMenuActions,
  locale: DesktopLocale = 'en',
): MenuItemConstructorOptions[] {
  const copy = LABELS[locale];
  return [
    {
      label: copy.appName,
      submenu: [
        { role: 'about', label: copy.about },
        updateItem(state, actions, locale),
        { type: 'separator' },
        // The host changes in the page's 更换主机 dialog, which confirms first; the menu lists no hosts.
        { label: copy.changeHost, click: () => page.send('change-host') },
        { type: 'separator' },
        {
          label: copy.settings,
          accelerator: 'CommandOrControl+,',
          click: () => page.send('settings'),
        },
        { type: 'separator' },
        { role: 'services', label: copy.services },
        { type: 'separator' },
        { role: 'hide', label: copy.hide },
        { role: 'hideOthers', label: copy.hideOthers },
        { role: 'unhide', label: copy.showAll },
        { type: 'separator' },
        { role: 'quit', label: copy.quit },
      ],
    },
    {
      label: copy.file,
      submenu: [
        {
          label: copy.newTask,
          accelerator: 'CommandOrControl+N',
          click: () => page.send('new-task'),
        },
        { type: 'separator' },
        { role: 'close', label: copy.close },
      ],
    },
    {
      label: copy.edit,
      submenu: [
        { role: 'undo', label: copy.undo },
        { role: 'redo', label: copy.redo },
        { type: 'separator' },
        { role: 'cut', label: copy.cut },
        { role: 'copy', label: copy.copy },
        { role: 'paste', label: copy.paste },
        { role: 'pasteAndMatchStyle', label: copy.pasteAndMatchStyle },
        { role: 'delete', label: copy.delete },
        { role: 'selectAll', label: copy.selectAll },
        { type: 'separator' },
        { label: copy.find, accelerator: 'CommandOrControl+F', click: () => page.send('search') },
      ],
    },
    {
      label: copy.view,
      submenu: [
        page.reload !== undefined
          ? { label: copy.reload, accelerator: 'CommandOrControl+R', click: page.reload }
          : { role: 'reload', label: copy.reload },
        page.forceReload !== undefined
          ? {
              label: copy.forceReload,
              accelerator: 'CommandOrControl+Shift+R',
              click: page.forceReload,
            }
          : { role: 'forceReload', label: copy.forceReload },
        { role: 'toggleDevTools', label: copy.toggleDevTools },
        { type: 'separator' },
        { role: 'resetZoom', label: copy.resetZoom },
        { role: 'zoomIn', label: copy.zoomIn, accelerator: 'CommandOrControl+=' },
        { role: 'zoomOut', label: copy.zoomOut },
        { type: 'separator' },
        { role: 'togglefullscreen', label: copy.enterFullScreen },
      ],
    },
    {
      label: copy.history,
      submenu: [
        { label: copy.back, accelerator: 'CommandOrControl+[', click: page.back },
        { label: copy.forward, accelerator: 'CommandOrControl+]', click: page.forward },
      ],
    },
    { role: 'windowMenu', label: copy.window },
  ];
}
