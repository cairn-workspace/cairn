import { BRAND } from '@cairn/shared';
import { envProxyPlan } from '@cairn/shared/env-proxy';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

export function followTerminalProxy(
  serverUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const { proxy, shown, ignored } = envProxyPlan(env, serverUrl);
  if (proxy !== null)
    setGlobalDispatcher(
      new EnvHttpProxyAgent({
        ...proxy,
        allowH2: false,
        connect: { autoSelectFamilyAttemptTimeout: 2000 },
      }),
    );
  if (shown !== null) return `[${BRAND.runnerCommandName}] Proxy: ${shown}`;
  return ignored ? `[${BRAND.runnerCommandName}] Proxy: not an http(s) URL, ignored` : null;
}

export function loopbackNoProxy(
  env: NodeJS.ProcessEnv,
  serverUrl: string | undefined,
): string | undefined {
  if (!serverUrl) return undefined;
  let host: string;
  try {
    host = new URL(serverUrl).hostname;
  } catch {
    return undefined;
  }
  const bare = host.replace(/^\[|\]$/g, '');
  if (bare !== '127.0.0.1' && bare !== 'localhost' && bare !== '::1') return undefined;
  const existing = env.NO_PROXY ?? env.no_proxy ?? '';
  const list = existing
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  if (!list.includes(bare)) list.push(bare);
  return list.join(',');
}
