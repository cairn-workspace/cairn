import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { resolveAcpSpawnCommand } from '../acp/platform.js';

export const DOUBAO_BIN_ENV = 'OAR_DOUBAO_BIN';
export const DOUBAO_NPM_PACKAGE = '@bytedance/doubao-cli';
export const DOUBAO_INSTALL_SOURCE = 'https://www.npmjs.com/package/@bytedance/doubao-cli';

export interface DoubaoLocationOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
}

function homeOf(opts: DoubaoLocationOptions): string {
  if (opts.homeDir !== undefined) return opts.homeDir;
  const env = opts.env ?? process.env;
  const fromEnv = (opts.platform ?? process.platform) === 'win32' ? env.USERPROFILE : env.HOME;
  return fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : homedir();
}

export function doubaoInstallPrefix(opts: DoubaoLocationOptions = {}): string {
  const path = (opts.platform ?? process.platform) === 'win32' ? win32 : posix;
  return path.join(homeOf(opts), '.local');
}

export function doubaoManagedBinary(opts: DoubaoLocationOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const prefix = doubaoInstallPrefix(opts);
  return platform === 'win32'
    ? win32.join(prefix, 'doubao.cmd')
    : posix.join(prefix, 'bin', 'doubao');
}

export function resolveDoubaoBinary(opts: DoubaoLocationOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const pinned = env[DOUBAO_BIN_ENV]?.trim();
  if (pinned !== undefined && pinned !== '') return exists(pinned) ? pinned : null;
  const managed = doubaoManagedBinary(opts);
  if (exists(managed)) return managed;
  const platform = opts.platform ?? process.platform;
  const homeDir = homeOf(opts);
  const resolved = resolveAcpSpawnCommand('doubao', [], {
    env,
    platform,
    homeDir,
    ...(opts.exists !== undefined
      ? { isExecutableFile: opts.exists, fileExists: opts.exists }
      : {}),
  });
  return resolved?.resolvedPath ?? null;
}
