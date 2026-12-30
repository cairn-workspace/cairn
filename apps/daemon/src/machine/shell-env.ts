import { join } from 'node:path';
import { resolveCairnHome } from '@cairn/shared/node';
import { type ApplyLoginShellEnvOptions, applyLoginShellEnv } from '@cairn/shared/shell-env';

export async function ensureDaemonShellEnv(
  options: ApplyLoginShellEnvOptions = {},
): Promise<boolean> {
  const cacheHome = resolveCairnHome();
  return applyLoginShellEnv({
    onlyWhenNonTty: true,
    cachePath: join(cacheHome, 'shell-environment-cache.json'),
    ...options,
  });
}
