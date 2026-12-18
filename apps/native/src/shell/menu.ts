import { effect } from 'nsh';
import { Application, Menu } from 'nsh/desktop';
import { emitToPage, webRef } from '../webhost/ref.js';
import { copyFor } from './copy.js';
import { lang, route, updateView } from './state.js';
import { checkAndDownload } from './updater.js';
import { shellVersion } from './version.js';

const PAGE_COMMANDS = ['settings', 'new-task', 'search', 'back', 'forward', 'change-host'] as const;
export type PageCommand = (typeof PAGE_COMMANDS)[number];

export function runCommand(command: PageCommand): void {
  if (command === 'change-host') {
    route.set('/native/hosts');
    return;
  }
  emitToPage('cairn:menu', command);
}

export function rebuildMenu(): void {
  const copy = copyFor(lang());
  const update = updateView();
  Menu.setApplicationMenu([
    {
      label: copy.appName,
      submenu: [
        { role: 'about' },
        {
          label:
            update.status === 'ready'
              ? copy.restartToUpdate
              : update.status === 'checking'
                ? copy.checking
                : copy.checkUpdates,
          disabled: update.status === 'checking',
          onSelect: () =>
            update.status === 'ready'
              ? Application.restart()
              : void checkAndDownload(shellVersion()),
        },
        { type: 'separator' },
        { label: copy.changeHost, onSelect: () => runCommand('change-host') },
        { type: 'separator' },
        { label: copy.settings, shortcut: 'mod+,', onSelect: () => runCommand('settings') },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'showAll' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: copy.file,
      submenu: [
        { label: copy.newTask, shortcut: 'mod+n', onSelect: () => runCommand('new-task') },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', shortcut: 'mod+z' },
        { role: 'redo', shortcut: 'mod+shift+z' },
        { type: 'separator' },
        { role: 'cut', shortcut: 'mod+x' },
        { role: 'copy', shortcut: 'mod+c' },
        { role: 'paste', shortcut: 'mod+v' },
        { role: 'selectAll', shortcut: 'mod+a' },
        { type: 'separator' },
        { label: copy.find, shortcut: 'mod+f', onSelect: () => runCommand('search') },
      ],
    },
    {
      label: copy.view,
      submenu: [
        { label: copy.reload, shortcut: 'mod+r', onSelect: () => webRef()?.reload() },
        { label: copy.forceReload, shortcut: 'mod+shift+r', onSelect: () => webRef()?.reload() },
        { type: 'separator' },
        { role: 'toggleFullScreen' },
      ],
    },
    {
      label: copy.history,
      submenu: [
        { label: copy.back, shortcut: 'mod+[', onSelect: () => runCommand('back') },
        { label: copy.forward, shortcut: 'mod+]', onSelect: () => runCommand('forward') },
      ],
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
  ]);
}

export function startMenu(): void {
  effect(() => {
    rebuildMenu();
  });
}
