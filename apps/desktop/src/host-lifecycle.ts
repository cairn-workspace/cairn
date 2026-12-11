import {
  INSECURE_HOST_LINE,
  InsecureRemoteUrlError,
  LOCAL_CONNECTION_ID,
  setActiveConnection,
} from './connections.js';
import type { DesktopLocale } from './locale.js';

export type HostIpcAction = 'status' | 'add-remote' | 'remove-remote' | 'switch' | 'set-resident';

export function canInvokeHostIpc(
  activeKind: 'local' | 'remote',
  action: HostIpcAction,
  targetId?: string,
): boolean {
  if (activeKind === 'local') return true;
  if (action === 'status') return true;
  if (action === 'switch') return targetId === LOCAL_CONNECTION_ID;
  return false;
}

export function canSwitchHost(
  activeKind: 'local' | 'remote',
  offline: boolean,
  targetId: string,
): boolean {
  if (targetId === '') return false;
  if (offline) return true;
  return canInvokeHostIpc(activeKind, 'switch', targetId);
}

// Cairn restarts on the chosen host. A host saved at plain http on another computer is not switched to;
// the one line says why, since a menu click has no page to show it on.
export function switchActiveHost(
  userData: string,
  id: string,
  opts: { locale: DesktopLocale; say: (line: string) => void; restart: () => void },
): void {
  try {
    setActiveConnection(userData, id);
  } catch (error) {
    if (!(error instanceof InsecureRemoteUrlError)) throw error;
    opts.say(INSECURE_HOST_LINE[opts.locale]);
    return;
  }
  opts.restart();
}

export async function probeRemoteReachable(url: string, timeoutMs = 5_000): Promise<void> {
  try {
    await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(`Cannot connect to ${url}`);
  }
}
