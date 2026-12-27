import { envProxyPlan } from '@cairn/shared/env-proxy';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

export function installEnvProxy(env: NodeJS.ProcessEnv = process.env): {
  proxy: string | null;
  ignored: boolean;
} {
  const { proxy, shown, ignored } = envProxyPlan(env);
  if (proxy !== null) setGlobalDispatcher(new EnvHttpProxyAgent(proxy));
  return { proxy: shown, ignored };
}
