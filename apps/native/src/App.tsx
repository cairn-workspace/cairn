import './shims/intl-plural.js';
import { locale, mount, signal, UrlScheme } from 'nsh';
import { Application, currentWindow, Window } from 'nsh/desktop';
import process from 'process';
import { routeForDeepLink } from './core/deeplink.js';
import { registerNativeRoute } from './core/routes.js';
import './coordinator/register.js';
import { AboutScreen } from './screens/AboutScreen.js';
import { HostsScreen } from './screens/HostsScreen.js';
import { stopAwake } from './shell/awake.js';
import { langOf } from './shell/copy.js';
import { loadHostFile } from './shell/hostStore.js';
import { startMenu } from './shell/menu.js';
import { startNotifications } from './shell/notifications.js';
import { windowFocused } from './shell/presence.js';
import { Shell } from './shell/Shell.js';
import { hostTarget, lang, route, updateView } from './shell/state.js';
import { showMain, startTray } from './shell/tray.js';
import { startUpdateLoop } from './shell/updater.js';
import { shellVersion } from './shell/version.js';
import { startTelemetry } from './telemetry/runtime.js';

const startedAt = Date.now();
const firstFrameAt = signal<number | null>(null);

registerNativeRoute({ pattern: '/native/hosts', render: () => <HostsScreen /> });
registerNativeRoute({ pattern: '/native/about', render: () => <AboutScreen /> });

function Root() {
  const win = currentWindow();
  win.on('closePress', () => win.hide());
  win.on('focusChange', ({ focused }) => windowFocused.set(focused));
  Application.setQuitMode('explicit');
  Application.on('reopen', showMain);
  Application.on('quit', stopAwake);
  UrlScheme.on('open', ({ url }) => {
    const target = routeForDeepLink(url);
    if (target === null) return;
    showMain();
    route.set(target);
  });
  lang.set(langOf(locale()));
  startNotifications();
  startMenu();
  startTray();
  loadHostFile().then(() => {
    const start = process.env.CAIRN_NATIVE_ROUTE;
    if (start !== undefined && start !== '') route.set(start);
    else if (hostTarget().kind === 'local') route.set('/native/hosts');
    startUpdateLoop(shellVersion());
    startTelemetry(startedAt, () => firstFrameAt());
  });
  setTimeout(() => firstFrameAt.set(Date.now()), 0);
  void updateView;
  return <Shell />;
}

mount(() => (
  <Window id="main" title="Cairn">
    <Root />
  </Window>
));

export { Window };
