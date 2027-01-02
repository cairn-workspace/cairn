import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ENV_VARS,
  formatServerConnectUrl,
  OWNER_PASSWORD_MAX_CHARS,
  OWNER_PASSWORD_MIN_CHARS,
  parseServerUrlFile,
  SERVER_URL_FILE_NAME,
} from '@cairn/shared';
import { hasOwnerPassword, writeOwnerPassword } from '@cairn/shared/owner-password';

export const SERVER_OWNER_FILE = 'server-owner.json';
export const CAIRN_MANAGED_BY_ENV = 'CAIRN_MANAGED_BY';
export const LAUNCHD_MANAGED_BY = 'launchd';

export interface LaunchdServerOwnerRecord {
  pid: number;
  port: number;
  origin: string;
  managedBy: typeof LAUNCHD_MANAGED_BY;
  startedAt: number;
}

export function isLaunchdManaged(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CAIRN_MANAGED_BY_ENV] === LAUNCHD_MANAGED_BY;
}

export function writeLaunchdServerOwner(
  homeDir: string,
  port: number,
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
  startedAt: number = Date.now(),
): boolean {
  if (!isLaunchdManaged(env)) return false;
  const path = join(homeDir, SERVER_OWNER_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const record: LaunchdServerOwnerRecord = {
    pid,
    port,
    origin: `http://127.0.0.1:${port}`,
    managedBy: LAUNCHD_MANAGED_BY,
    startedAt,
  };
  const tempPath = `${path}.${pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempPath, path);
  return true;
}

export function clearLaunchdServerOwner(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
): boolean {
  if (!isLaunchdManaged(env)) return false;
  const path = join(homeDir, SERVER_OWNER_FILE);
  if (!existsSync(path)) return false;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown };
    if (parsed.pid !== pid) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

function configuredInitialPassword(env: NodeJS.ProcessEnv): string | null {
  const raw = env[ENV_VARS.password];
  return raw !== undefined && raw !== '' ? raw : null;
}

export function ownerPasswordStartupRefusal(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const password = configuredInitialPassword(env);
  if (password === null || hasOwnerPassword(homeDir)) return null;
  if (password.length < OWNER_PASSWORD_MIN_CHARS || password.length > OWNER_PASSWORD_MAX_CHARS) {
    return `${ENV_VARS.password} must be between ${OWNER_PASSWORD_MIN_CHARS} and ${OWNER_PASSWORD_MAX_CHARS} characters — refusing to start`;
  }
  return null;
}

export function ensureInitialOwnerPassword(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): 'created' | 'preserved' | 'unset' {
  const password = configuredInitialPassword(env);
  if (password === null) return 'unset';
  if (hasOwnerPassword(homeDir)) return 'preserved';
  writeOwnerPassword(homeDir, password);
  return 'created';
}

export function writeServerUrlFile(
  homeDir: string,
  address: string,
  port: number,
  pid: number = process.pid,
): string {
  const url = formatServerConnectUrl(address, port);
  const path = join(homeDir, SERVER_URL_FILE_NAME);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${pid}.tmp`;
  writeFileSync(tempPath, `${url}\n`, { mode: 0o600 });
  renameSync(tempPath, path);
  return url;
}

export function clearServerUrlFile(homeDir: string, expectedUrl: string): boolean {
  const path = join(homeDir, SERVER_URL_FILE_NAME);
  if (!existsSync(path)) return false;
  try {
    const current = parseServerUrlFile(readFileSync(path, 'utf8'));
    if (current !== expectedUrl) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}
