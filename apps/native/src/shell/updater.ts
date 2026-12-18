import { Application } from 'nsh/desktop';
import { checkForUpdate, downloadUpdate, installAndRestart, installOnQuit } from 'nsh/updater';
import process from 'process';
import { emitToPage } from '../webhost/ref.js';
import { type UpdateView, updateView } from './state.js';

export const DEFAULT_FEED =
  'https://github.com/xiechimon/cairn/releases/download/desktop-preview/nsh-latest.json';

const CHECK_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

export function feedUrl(): string {
  const override = process.env.CAIRN_NATIVE_UPDATE_URL;
  return override !== undefined && override !== '' ? override : DEFAULT_FEED;
}

function publish(view: UpdateView): void {
  updateView.set(view);
  emitToPage('cairn:update-state', toPageState(view));
}

export function toPageState(view: UpdateView): unknown {
  switch (view.status) {
    case 'idle':
      return { status: 'idle' };
    case 'checking':
      return { status: 'checking' };
    case 'current':
      return { status: 'current', version: view.version };
    case 'available':
      return { status: 'available', version: view.version };
    case 'downloading':
      return { status: 'downloading', version: view.version, percent: view.percent };
    case 'ready':
      return { status: 'ready', version: view.version };
    case 'installing':
      return { status: 'installing', version: view.version };
    case 'error':
      return { status: 'error', message: view.message };
  }
}

let busy = false;

export async function checkAndDownload(currentVersion: string): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    publish({ status: 'checking' });
    const update = await checkForUpdate({ url: feedUrl() });
    if (update === null) {
      publish({ status: 'current', version: currentVersion });
      return;
    }
    if (!update.canInstall) {
      publish({ status: 'available', version: update.version });
      return;
    }
    publish({ status: 'downloading', version: update.version, percent: 0 });
    await downloadUpdate(({ received, total }) => {
      publish({
        status: 'downloading',
        version: update.version,
        percent: total ? (received / total) * 100 : 0,
      });
    });
    await installOnQuit();
    publish({ status: 'ready', version: update.version });
  } catch (error) {
    publish({ status: 'error', message: error instanceof Error ? error.message : String(error) });
  } finally {
    busy = false;
  }
}

export async function installNow(): Promise<{ ok: boolean; reason?: string }> {
  const view = updateView();
  if (view.status !== 'ready') return { ok: false, reason: 'no update is ready' };
  publish({ status: 'installing', version: view.version });
  try {
    publish({ status: 'installing', version: view.version });
    Application.restart();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export function startUpdateLoop(currentVersion: string): void {
  setTimeout(() => {
    void checkAndDownload(currentVersion);
    setInterval(() => void checkAndDownload(currentVersion), CHECK_INTERVAL_MS);
  }, CHECK_DELAY_MS);
}

export { installAndRestart };
