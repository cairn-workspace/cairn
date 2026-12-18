import { setColorScheme } from 'nsh';
import { Application } from 'nsh/desktop';
import { awakeMode, isAwake, type KeepAwakeMode, setAwake } from './awake.js';
import { copyFor, langOf } from './copy.js';
import { hostFile, loadHostFile, updateHostFile } from './hostStore.js';
import {
  addHost,
  clearDeviceToken,
  pairRemote,
  readDeviceToken,
  refusalText,
  removeHost,
  saveDeviceToken,
  statusOf,
  switchHost,
} from './hosts.js';
import { rebuildMenu } from './menu.js';
import { dismissNotification, sendNotification } from './notifications.js';
import { windowFocused } from './presence.js';
import { lang, updateView } from './state.js';
import { publishTray, trayState } from './tray.js';
import { checkAndDownload, installNow, toPageState } from './updater.js';
import { shellVersion } from './version.js';

type Args = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export async function invokeCommand(cmd: string, args: Args): Promise<unknown> {
  switch (cmd) {
    case 'host_status':
      return statusOf(hostFile());
    case 'host_add_remote': {
      const result = await addHost(str(args.name), str(args.url));
      if (!result.ok) throw new Error(refusalText(copyFor(lang()), result.refusal));
      return statusOf(hostFile());
    }
    case 'host_remove_remote':
      await removeHost(str(args.id));
      return statusOf(hostFile());
    case 'host_save_device_token':
      await saveDeviceToken(str(args.origin), str(args.token), strOrNull(args.environmentId));
      return null;
    case 'host_pair_remote':
      return pairRemote({
        origin: str(args.origin),
        code: str(args.code),
        environmentId: strOrNull(args.environmentId),
        name: str(args.name),
      });
    case 'host_get_device_token':
      return readDeviceToken(await loadHostFile(), str(args.origin), strOrNull(args.environmentId));
    case 'host_clear_device_token':
      await clearDeviceToken(str(args.origin), strOrNull(args.environmentId));
      return null;
    case 'host_switch': {
      await switchHost(str(args.id));
      return statusOf(hostFile());
    }
    case 'host_set_resident':
      return statusOf(hostFile());
    case 'host_transition':
      return null;
    case 'host_discover_lan':
      return [];
    case 'set_app_locale': {
      lang.set(langOf(str(args.locale)));
      rebuildMenu();
      publishTray();
      return null;
    }
    case 'set_app_theme': {
      const theme = str(args.theme);
      if (theme === 'light' || theme === 'dark') setColorScheme(theme);
      return null;
    }
    case 'get_app_preferences':
      return { locale: lang(), theme: 'system' };
    case 'get_boot_copy':
    case 'get_boot_error':
      return null;
    case 'retry_boot':
    case 'finish_startup':
    case 'set_window_controls_visible':
    case 'cairn_start_window_drag':
    case 'report_ui_busy_state':
    case 'set_runner_enabled':
      return null;
    case 'toggle_keep_awake': {
      const mode = (str(args.mode) as KeepAwakeMode) || awakeMode();
      const enabled = args.enabled !== false;
      setAwake(mode, enabled);
      publishTray();
      return isAwake();
    }
    case 'get_presence_state':
      return {
        clientId: 'nsh-mac',
        mainWindowOpen: true,
        windowFocused: windowFocused(),
        locked: false,
        sleeping: false,
        systemIdleSec: 0,
      };
    case 'get_update_state':
      return toPageState(updateView());
    case 'check_for_updates':
      await checkAndDownload(shellVersion());
      return toPageState(updateView());
    case 'install_update':
      return installNow();
    case 'send_notification':
      await sendNotification({
        title: str(args.title),
        body: str(args.body),
        tag: strOrNull(args.tag),
        href: strOrNull(args.href),
        deliveryId: strOrNull(args.deliveryId),
      });
      return null;
    case 'dismiss_notification':
      dismissNotification(str(args.tag));
      return null;
    case 'get_tray_state':
      return trayState();
    case 'set_tray_menu':
      return null;
    case 'macos_unlock_status':
      return { supported: false };
    case 'macos_unlock_save':
      throw new Error('Keychain unlock is not part of this build.');
    case 'macos_unlock_clear':
      return { supported: false };
    case 'quit_app':
      Application.quit();
      return null;
    default:
      throw new Error(`unknown command ${cmd}`);
  }
}

export { updateHostFile };
