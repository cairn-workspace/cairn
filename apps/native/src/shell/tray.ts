import { effect } from 'nsh';
import { Application, Tray, Window } from 'nsh/desktop';
import tray from '../../assets/tray.svg';
import { awakeMode, isAwake, setAwake } from './awake.js';
import { copyFor } from './copy.js';
import { hostName, hostTarget, lang, route, updateView } from './state.js';
import { checkAndDownload } from './updater.js';
import { shellVersion } from './version.js';

export function trayState(): { awake: boolean; mode: string; host: string | null } {
  return { awake: isAwake(), mode: awakeMode(), host: hostName() };
}

export function showMain(): void {
  const main = Window.get('main');
  main?.show();
  main?.focus();
}

export function publishTray(): void {
  const copy = copyFor(lang());
  const target = hostTarget();
  const name = hostName();
  const hostLabel =
    target.kind === 'local' ? copy.hostLocal : `${copy.hostPrefix}${name ?? copy.appName}`;
  const update = updateView();
  Tray.set({
    icon: tray,
    tooltip: copy.appName,
    onClick: () => showMain(),
    menu: [
      { label: copy.openApp, onSelect: showMain },
      { label: hostLabel, disabled: true },
      {
        label: copy.changeHost,
        onSelect: () => {
          showMain();
          route.set('/native/hosts');
        },
      },
      { type: 'separator' },
      {
        label: copy.stayAwake,
        checked: isAwake(),
        onSelect: () => {
          setAwake('system', !isAwake());
          publishTray();
        },
      },
      { type: 'separator' },
      {
        label:
          update.status === 'ready'
            ? copy.restartToUpdate
            : update.status === 'checking'
              ? copy.checking
              : copy.checkUpdates,
        disabled: update.status === 'checking',
        onSelect: () =>
          update.status === 'ready' ? Application.restart() : void checkAndDownload(shellVersion()),
      },
      { type: 'separator' },
      { label: copy.quit, shortcut: 'mod+q', onSelect: () => Application.quit() },
    ],
  });
}

export function startTray(): void {
  effect(() => {
    publishTray();
  });
}
