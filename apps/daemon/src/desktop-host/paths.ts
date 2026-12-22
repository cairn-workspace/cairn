import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DesktopHostPaths {
  readonly appDataDir: string;
  readonly hostFile: string;
  readonly runtimeFile: string;
  readonly tokenFile: string;
  readonly clientIdFile: string;
  readonly updaterStateFile: string;
  readonly updatesDir: string;
  readonly serverEntry: string;
  readonly serverDir: string;
  readonly runnerEntry: string;
  readonly runnerDir: string;
  readonly webDir: string | undefined;
}

export function resolveDesktopAppDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env.CAIRN_DESKTOP_DATA_DIR?.trim();
  if (override) return resolve(override);
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'com.xiechimon.cairn');
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  return join(xdg, 'com.xiechimon.cairn');
}

export function resolveDesktopHostPaths(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly repoRoot?: string;
  readonly serverEntry?: string;
  readonly runnerEntry?: string;
  readonly webDir?: string;
}): DesktopHostPaths {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? homedir();
  const appDataDir = resolveDesktopAppDataDir(env, platform, home);
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = options?.repoRoot ?? resolve(currentDir, '..', '..', '..', '..');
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
  const webDir = options?.webDir ?? (env.CAIRN_WEB_DIR?.trim() || join(serverDir, 'web'));

  return {
    appDataDir,
    hostFile: join(appDataDir, 'cairn-host.json'),
    runtimeFile: join(appDataDir, 'desktop-host.runtime.json'),
    tokenFile: join(appDataDir, 'desktop-device-tokens.json'),
    clientIdFile: join(appDataDir, 'desktop-client-id'),
    updaterStateFile: join(appDataDir, 'nsh-updater-state.json'),
    updatesDir: join(appDataDir, 'updates'),
    serverEntry,
    serverDir,
    runnerEntry,
    runnerDir,
    webDir,
  };
}
