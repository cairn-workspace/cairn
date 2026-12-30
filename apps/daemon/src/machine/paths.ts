import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND, ENV_VARS } from '@cairn/shared';

export const DAEMON_DESKTOP_APP_ID = 'com.xiechimon.cairn';

export interface DesktopHostPaths {
  readonly appDataDir: string;
  readonly hostFile: string;
  readonly runtimeFile: string;
  readonly tokenFile: string;
  readonly clientIdFile: string;
  readonly serverEntry: string;
  readonly serverDir: string;
  readonly runnerEntry: string;
  readonly runnerDir: string;
}

export interface DaemonDiskPaths {
  readonly cairnHome: string;
  readonly workspacesDir: string;
  readonly desktopAppDataDir: string;
}

export function resolveCairnHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  explicitHome?: string,
): string {
  if (explicitHome !== undefined) return resolve(explicitHome);
  const envHome = env[ENV_VARS.home]?.trim();
  if (envHome && envHome.length > 0) return resolve(envHome);
  return resolve(join(home, BRAND.homeDirName));
}

export function resolveDesktopAppDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env.CAIRN_DESKTOP_DATA_DIR?.trim();
  if (override) return resolve(override);
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', DAEMON_DESKTOP_APP_ID);
  }
  const roaming = platform === 'win32' ? env.APPDATA?.trim() : undefined;
  if (roaming) return join(roaming, DAEMON_DESKTOP_APP_ID);
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  return join(xdg, DAEMON_DESKTOP_APP_ID);
}

export function resolveDesktopHostPaths(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly repoRoot?: string;
  readonly serverEntry?: string;
  readonly runnerEntry?: string;
}): DesktopHostPaths {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? homedir();
  const appDataDir = resolveDesktopAppDataDir(env, platform, home);
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = options?.repoRoot ?? resolve(currentDir, '..', '..', '..');
  const serverEntry =
    options?.serverEntry ??
    env.CAIRN_LOCAL_SERVER_ENTRY?.trim() ??
    join(repoRoot, 'apps', 'server', 'src', 'index.ts');
  const runnerEntry =
    options?.runnerEntry ??
    env.CAIRN_LOCAL_RUNNER_ENTRY?.trim() ??
    join(repoRoot, 'apps', 'daemon', 'src', 'cli.ts');
  const serverDir = dirname(dirname(serverEntry));
  const runnerDir = dirname(dirname(runnerEntry));

  return {
    appDataDir,
    hostFile: join(appDataDir, 'cairn-host.json'),
    runtimeFile: join(appDataDir, 'desktop-host.runtime.json'),
    tokenFile: join(appDataDir, 'desktop-device-tokens.json'),
    clientIdFile: join(appDataDir, 'desktop-client-id'),
    serverEntry,
    serverDir,
    runnerEntry,
    runnerDir,
  };
}

export function resolveDaemonDiskPaths(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly explicitHome?: string;
  readonly workspacesDir?: string;
}): DaemonDiskPaths {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? homedir();
  const cairnHome = resolveCairnHomeDir(env, home, options?.explicitHome);
  const workspacesDir = resolve(options?.workspacesDir ?? join(cairnHome, 'workspaces'));
  const desktopAppDataDir = resolveDesktopAppDataDir(env, platform, home);
  return { cairnHome, workspacesDir, desktopAppDataDir };
}
