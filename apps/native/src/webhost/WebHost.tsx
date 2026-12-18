import type { WebViewRef } from 'nsh';
import { cleanup, openUrl, untracked, View, WebView } from 'nsh';
import process from 'process';
import { DESKTOP_BRIDGE_SCRIPT } from '../core/bridge.gen.js';
import {
  LINK_POLICY_SCRIPT,
  parsePageMessage,
  replyScript,
  TAURI_SHIM_SCRIPT,
} from '../core/bridge.js';
import { classifyLink } from '../core/links.js';
import { isNativeRoute } from '../core/routes.js';
import { invokeCommand } from '../shell/commands.js';
import { windowFocused } from '../shell/presence.js';
import { hostOrigin, route, webLoading, webViewMounted } from '../shell/state.js';
import { color } from '../theme/theme.js';
import { setWebRef } from './ref.js';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CairnDesktop/mac';
const PAGE_SCRIPT = [TAURI_SHIM_SCRIPT, DESKTOP_BRIDGE_SCRIPT, LINK_POLICY_SCRIPT].join('\n');

export function handleLink(href: string): void {
  const origin = hostOrigin();
  if (origin === null) return;
  const verdict = classifyLink(href, { hostOrigin: origin, isNativeRoute });
  if (verdict.kind === 'native') route.set(verdict.route);
  else if (verdict.kind === 'system-browser') void openUrl(verdict.url);
}

export function WebHost() {
  const origin = untracked(hostOrigin);
  if (origin === null) return <View style={{ flex: 1 }} />;
  const startPath = untracked(route);
  let web: WebViewRef | undefined;
  webViewMounted.set(true);
  cleanup(() => {
    webViewMounted.set(false);
    webLoading.set(false);
    setWebRef(null);
  });
  return (
    <View style={{ flex: 1, backgroundColor: color('canvas') }} testID="web-host">
      <WebView
        testID="web"
        ref={(r: WebViewRef) => {
          web = r;
          setWebRef(r);
        }}
        src={new URL(startPath, origin).toString()}
        allowOrigin={origin}
        userAgent={USER_AGENT}
        style={{ flex: 1 }}
        injectedJavaScriptBeforeContentLoaded={PAGE_SCRIPT}
        onLoadStart={() => webLoading.set(true)}
        onLoad={() => webLoading.set(false)}
        onError={(e) => console.error(`web-error ${e.message}`)}
        onNavigationStateChange={(nav) => {
          try {
            const url = new URL(nav.url);
            if (url.origin === origin) route.set(`${url.pathname}${url.search}`);
          } catch {
            void web;
          }
        }}
        onMessage={(event) => {
          const inbound = parsePageMessage(event.data);
          if (inbound === null) return;
          if (inbound.kind === 'notice') {
            if (inbound.notice.type === 'link') handleLink(inbound.notice.href);
            if (inbound.notice.type === 'page-error')
              console.error(`page-error ${inbound.notice.message}`);
            return;
          }
          const { id, cmd, args } = inbound.request;
          invokeCommand(cmd, args).then(
            (payload) => {
              web?.injectJavaScript(replyScript(id, true, payload));
            },
            (error: unknown) =>
              web?.injectJavaScript(
                replyScript(id, false, error instanceof Error ? error.message : String(error)),
              ),
          );
        }}
      />
    </View>
  );
}

export function webEnvInfo(): string {
  return `${process.env.CAIRN_NATIVE_HOST ?? ''}|${windowFocused() ? 'focused' : 'idle'}`;
}
