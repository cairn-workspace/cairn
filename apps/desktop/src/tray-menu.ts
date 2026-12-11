import type { KeepAwakeMode } from '@cairn/shared';
import type { MenuItemConstructorOptions } from 'electron';
import type { DesktopLocale } from './locale.js';

export interface TrayMenuActions {
  open: () => void;
  setKeepAwake: (mode: KeepAwakeMode) => void;
  /** Opens the window's 更换主机 dialog. */
  changeHost: () => void;
  runnerServed?: boolean;
  quit: () => void;
}

const LABELS = {
  zh: {
    status: (host: string | null) => (host === null ? '正在运行' : `已连接 ${host}`),
    served: '由本机已在运行的 Cairn 执行机服务',
    open: '打开 Cairn',
    changeHost: '更换主机…',
    keepAwakeHeading: '有任务运行时保持唤醒',
    screenOn: '屏幕常亮',
    system: '屏幕可熄灭',
    lidClosed: '合盖继续运行',
    quit: '退出 Cairn',
  },
  en: {
    status: (host: string | null) => (host === null ? 'Running' : `Running at ${host}`),
    served: "Served by this computer's Cairn runner",
    open: 'Open Cairn',
    changeHost: 'Change Host…',
    keepAwakeHeading: 'Stay awake while tasks run',
    screenOn: 'Keep the screen on',
    system: 'Let the screen sleep',
    lidClosed: 'Keep running with the lid closed',
    quit: 'Quit Cairn',
  },
} as const;

export function trayMenuTemplate(
  host: string | null,
  keepAwake: KeepAwakeMode,
  lidClosedAvailable: boolean,
  actions: TrayMenuActions,
  locale: DesktopLocale = 'en',
): MenuItemConstructorOptions[] {
  const copy = LABELS[locale];
  const effective = keepAwake === 'lid-closed' && !lidClosedAvailable ? 'system' : keepAwake;
  const choice = (mode: KeepAwakeMode, label: string): MenuItemConstructorOptions => ({
    label,
    type: 'radio',
    checked: effective === mode,
    click: () => actions.setKeepAwake(mode),
  });
  return [
    { label: actions.runnerServed === true ? copy.served : copy.status(host), enabled: false },
    { type: 'separator' },
    { label: copy.open, click: actions.open },
    { label: copy.changeHost, click: actions.changeHost },
    { label: copy.keepAwakeHeading, enabled: false },
    choice('screen-on', copy.screenOn),
    choice('system', copy.system),
    ...(lidClosedAvailable ? [choice('lid-closed', copy.lidClosed)] : []),
    { type: 'separator' },
    { label: copy.quit, accelerator: 'CommandOrControl+Q', click: actions.quit },
  ];
}
