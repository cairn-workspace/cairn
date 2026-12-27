import { isPrivateOrLocalHost } from '../records/mcp-connector.js';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

export interface EnvProxy {
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

export interface EnvProxyPlan {
  proxy: EnvProxy | null;
  shown: string | null;
  ignored: boolean;
}

function isProxyUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    return false;
  }
  return url.protocol === 'http:' || url.protocol === 'https:';
}

function directHost(serverUrl: string | undefined): string[] {
  if (serverUrl === undefined || !URL.canParse(serverUrl)) return [];
  const host = new URL(serverUrl).hostname.replace(/^\[|\]$/g, '');
  return isPrivateOrLocalHost(host) || !/[.:]/.test(host) ? [host] : [];
}

export function envProxyPlan(env: NodeJS.ProcessEnv, serverUrl?: string): EnvProxyPlan {
  const http = env.http_proxy || env.HTTP_PROXY || '';
  const https = env.https_proxy || env.HTTPS_PROXY || '';
  const httpProxy = isProxyUrl(http) ? http : '';
  const httpsProxy = isProxyUrl(https) ? https : '';
  const ignored = httpProxy !== http || httpsProxy !== https;
  if (!httpProxy && !httpsProxy) return { proxy: null, shown: null, ignored };
  const listed = (env.no_proxy ?? env.NO_PROXY ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
  const shown = new URL(httpsProxy || httpProxy);
  return {
    proxy: {
      httpProxy,
      httpsProxy,
      noProxy: [...new Set([...listed, ...LOOPBACK_HOSTS, ...directHost(serverUrl)])].join(','),
    },
    shown: `${shown.protocol}//${shown.host}`,
    ignored,
  };
}
