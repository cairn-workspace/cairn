import { isSecureHostOrigin, type RemoteRoute } from '@cairn/shared';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '::1', '[::1]', '0.0.0.0']);
const IPV4_LOOPBACK = /^127(?:\.\d{1,3}){3}$/;
const DOCKER_DEFAULT_BRIDGE = /^172\.17(?:\.\d{1,3}){2}$/;

// An address another device uses to reach this host: the page's own address, or one the server reports.
export interface HostAddress {
  origin: string;
  source: 'page' | 'tailnet' | 'lan';
}

function hostnameOf(origin: string): string | null {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(origin: string): boolean {
  const hostname = hostnameOf(origin);
  if (hostname === null) return true;
  return (
    LOOPBACK_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    IPV4_LOOPBACK.test(hostname)
  );
}

function isDockerBridgeOrigin(origin: string): boolean {
  const hostname = hostnameOf(origin);
  return hostname !== null && DOCKER_DEFAULT_BRIDGE.test(hostname);
}

export function hostAddressLabel(
  addresses: readonly HostAddress[],
  address: HostAddress,
  t: (key: string) => string,
): string {
  const base =
    address.source === 'page'
      ? t('当前页面地址')
      : address.source === 'tailnet'
        ? t('Tailscale')
        : t('局域网');
  const duplicateSource = addresses.filter((item) => item.source === address.source).length > 1;
  if (!duplicateSource) return base;
  try {
    return `${base} · ${new URL(address.origin).host}`;
  } catch {
    return `${base} · ${address.origin}`;
  }
}

// Every place that shows another device where to connect (访问地址, the pairing QR code, the Runner commands) takes its
// addresses from here, best first. Once an https address is known the plain-http ones are left out: a page opened over
// http on another computer is not a secure context, so its clipboard, notifications and microphone do not work.
export function hostAddresses(routes: RemoteRoute[], pageOrigin: string): HostAddress[] {
  const candidates: HostAddress[] = [];
  const add = (origin: string, source: HostAddress['source']) => {
    if (isLoopbackOrigin(origin)) return;
    if (candidates.some((candidate) => candidate.origin === origin)) return;
    candidates.push({ origin, source });
  };
  add(pageOrigin, 'page');
  for (const route of routes.filter((item) => item.kind === 'tailnet')) add(route.url, 'tailnet');
  const lan = routes.filter((item) => item.kind === 'lan');
  for (const route of lan.filter((item) => !isDockerBridgeOrigin(item.url))) add(route.url, 'lan');
  for (const route of lan.filter((item) => isDockerBridgeOrigin(item.url))) add(route.url, 'lan');
  const secure = candidates.filter((candidate) => isSecureHostOrigin(candidate.origin));
  return secure.length > 0 ? secure : candidates;
}
