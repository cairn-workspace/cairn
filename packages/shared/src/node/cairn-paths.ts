import { existsSync, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { BRAND, ENV_VARS } from '../index.js';

export const CAIRN_DESKTOP_APP_ID = 'com.xiechimon.cairn';

export interface ResolveCairnHomeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly userHome?: string;
  readonly explicitHome?: string;
}

export function resolveDesktopAppDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  userHome: string = homedir(),
): string {
  const override = env.CAIRN_DESKTOP_DATA_DIR?.trim();
  if (override) return resolve(override);
  if (platform === 'darwin') {
    return join(userHome, 'Library', 'Application Support', CAIRN_DESKTOP_APP_ID);
  }
  const roaming = platform === 'win32' ? env.APPDATA?.trim() : undefined;
  if (roaming) return join(roaming, CAIRN_DESKTOP_APP_ID);
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(userHome, '.config');
  return join(xdg, CAIRN_DESKTOP_APP_ID);
}

export function resolveCairnHome(options: ResolveCairnHomeOptions = {}): string {
  const explicitHome = options.explicitHome?.trim();
  if (explicitHome && explicitHome.length > 0) return resolve(explicitHome);

  const env = options.env ?? process.env;
  const envHome = env[ENV_VARS.home]?.trim();
  if (envHome && envHome.length > 0) return resolve(envHome);

  const userHome = options.userHome ?? homedir();
  const platform = options.platform ?? process.platform;
  const defaultHome = resolve(join(userHome, BRAND.homeDirName));
  const desktopAppDataDir = resolve(resolveDesktopAppDataDir(env, platform, userHome));

  if (
    desktopAppDataDir !== defaultHome &&
    !existsSync(join(defaultHome, 'server', 'server.db')) &&
    (existsSync(join(desktopAppDataDir, 'server', 'server.db')) ||
      existsSync(join(desktopAppDataDir, 'cairn-host.json')))
  ) {
    return desktopAppDataDir;
  }

  return defaultHome;
}

export function resolveServerDataDir(options: ResolveCairnHomeOptions = {}): string {
  const cairnHome = resolveCairnHome(options);
  const joined = join(cairnHome, 'server');
  return existsSync(joined) ? realpathSync(joined) : joined;
}

export function cleanupStaleEmptyParentServerDb(dbPath: string): boolean {
  if (dbPath === ':memory:') return false;
  if (basename(dbPath) !== 'server.db') return false;
  const serverDir = dirname(dbPath);
  if (basename(serverDir) !== 'server') return false;
  const parentDir = dirname(serverDir);
  if (parentDir === serverDir) return false;
  const strayPath = join(parentDir, 'server.db');
  try {
    const stat = lstatSync(strayPath);
    if (!stat.isFile() || stat.size !== 0) return false;
    if (existsSync(`${strayPath}-wal`) || existsSync(`${strayPath}-shm`)) return false;
    unlinkSync(strayPath);
    return true;
  } catch {
    return false;
  }
}
