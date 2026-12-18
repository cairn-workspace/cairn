import type { UpdateView } from './state.js';

export type Lang = 'en' | 'zh';

const en = {
  appName: 'Cairn',
  about: 'About Cairn',
  checkUpdates: 'Check for Updates…',
  checking: 'Checking for Updates…',
  upToDate: 'Cairn is up to date',
  updateDownloading: 'Downloading update',
  updateInstalling: 'Installing update…',
  updateFailed: 'Couldn’t check for updates. Try again later.',
  updateAvailable: 'Update available',
  restartToUpdate: 'Restart to Update',
  changeHost: 'Change Host…',
  settings: 'Settings…',
  file: 'File',
  newTask: 'New Task',
  view: 'View',
  reload: 'Reload',
  forceReload: 'Force Reload',
  history: 'History',
  back: 'Back',
  forward: 'Forward',
  find: 'Find',
  openApp: 'Open Cairn',
  hostLocal: 'Host: This Computer',
  hostPrefix: 'Host: ',
  stayAwake: 'Stay Awake',
  quit: 'Quit Cairn',
  hostsTitle: 'Hosts',
  hostsActive: 'In use',
  hostsSwitch: 'Switch',
  hostsRemove: 'Remove',
  hostsAdd: 'Add host',
  hostsAddress: 'Host address (https://…)',
  hostsName: 'Name',
  hostsLocalUnavailable: 'This computer as a host is not part of this build. Choose a remote host.',
  hostsConfirm: 'Change host? The window reloads from the new host.',
  hostsConfirmYes: 'Change',
  hostsCancel: 'Cancel',
  addressEmpty: 'Enter the host address.',
  addressInvalid: 'Enter an address that starts with https://.',
  addressInsecure: "Use the host's https:// URL.",
  addressCredentials: 'The address must not contain a user name or password.',
  aboutTitle: 'About this build',
};

const zh: { [K in keyof typeof en]: string } = {
  appName: 'Cairn',
  about: '关于 Cairn',
  checkUpdates: '检查更新…',
  checking: '正在检查更新…',
  upToDate: 'Cairn 已是最新版本',
  updateDownloading: '正在下载更新',
  updateInstalling: '正在安装更新…',
  updateFailed: '暂时无法检查更新，请稍后再试',
  updateAvailable: '有可用更新',
  restartToUpdate: '重启并更新',
  changeHost: '更换主机…',
  settings: '设置…',
  file: '文件',
  newTask: '新建任务',
  view: '显示',
  reload: '重新载入',
  forceReload: '强制重新载入',
  history: '历史',
  back: '后退',
  forward: '前进',
  find: '查找',
  openApp: '打开 Cairn',
  hostLocal: '主机：这台电脑',
  hostPrefix: '主机：',
  stayAwake: '保持唤醒',
  quit: '退出 Cairn',
  hostsTitle: '主机',
  hostsActive: '使用中',
  hostsSwitch: '更换',
  hostsRemove: '移除',
  hostsAdd: '添加主机',
  hostsAddress: '主机地址（https://…）',
  hostsName: '名称',
  hostsLocalUnavailable: '这个版本不含“这台电脑”作主机，请选择一个远程主机。',
  hostsConfirm: '更换主机？窗口会从新主机重新载入。',
  hostsConfirmYes: '更换',
  hostsCancel: '取消',
  addressEmpty: '请输入主机地址。',
  addressInvalid: '请输入以 https:// 开头的地址。',
  addressInsecure: '请使用主机的 https:// 地址。',
  addressCredentials: '地址中不能包含用户名或密码。',
  aboutTitle: '关于此版本',
};

export type Copy = typeof en;

export function copyFor(lang: Lang): Copy {
  return lang === 'zh' ? zh : en;
}

export function langOf(tag: string | null | undefined): Lang {
  return tag?.toLowerCase().startsWith('zh') === true ? 'zh' : 'en';
}

export function updateLine(view: UpdateView, copy: Copy): string {
  switch (view.status) {
    case 'idle':
      return '';
    case 'checking':
      return copy.checking;
    case 'current':
      return copy.upToDate;
    case 'available':
      return `${copy.updateAvailable} ${view.version}`;
    case 'downloading':
      return `${copy.updateDownloading} ${view.version} · ${Math.round(view.percent)}%`;
    case 'ready':
      return `${copy.restartToUpdate} ${view.version}`;
    case 'installing':
      return copy.updateInstalling;
    case 'error':
      return copy.updateFailed;
  }
}
