import { existsSync, lstatSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OarRunnerAccountVendor } from '@cairn/shared';
import { chmodPosixSync } from '@cairn/shared/posix-fs';

export function ensureDir0700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodPosixSync(dir, 0o700);
  } catch {}
}

function linkSharedHistorySubdir(sharedRoot: string, accountDir: string, subdir: string): void {
  ensureDir0700(sharedRoot);
  const linkPath = join(accountDir, subdir);
  try {
    if (lstatSync(linkPath)) return;
  } catch {}
  try {
    symlinkSync(sharedRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {}
}

export function accountDirFor(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
): string {
  return join(home, 'accounts', vendor, accountId);
}

export function antigravityOwnStoreDir(accountDir: string): string {
  return join(accountDir, '.gemini');
}

export function createAntigravityOwnStore(home: string, accountId: string): void {
  ensureDir0700(antigravityOwnStoreDir(accountDirFor(home, 'antigravity', accountId)));
}

export function accountProbeEnvFor(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
): Record<string, string> {
  const env = accountEnvFor(home, vendor, accountId);
  return vendor === 'antigravity' && env.GEMINI_HOME !== undefined
    ? { ...env, HOME: dirname(env.GEMINI_HOME) }
    : env;
}

export function accountEnvFor(
  home: string,
  vendor: OarRunnerAccountVendor,
  accountId: string,
): Record<string, string> {
  const dir = accountDirFor(home, vendor, accountId);
  ensureDir0700(dir);
  switch (vendor) {
    case 'claude':
      linkSharedHistorySubdir(
        join(home, 'accounts', 'claude', '_shared', 'projects'),
        dir,
        'projects',
      );
      return { CLAUDE_CONFIG_DIR: dir };
    case 'codex':
      linkSharedHistorySubdir(
        join(home, 'accounts', 'codex', '_shared', 'sessions'),
        dir,
        'sessions',
      );
      return { CODEX_HOME: dir };
    case 'antigravity': {
      const store = antigravityOwnStoreDir(dir);
      return existsSync(store) ? { GEMINI_HOME: store, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } : {};
    }
    case 'codebuddy':
      return { CODEBUDDY_CONFIG_DIR: dir };
    default: {
      const dataDir = join(dir, 'data');
      const stateDir = join(dir, 'state');
      const configDir = join(dir, 'config');
      ensureDir0700(dataDir);
      ensureDir0700(stateDir);
      ensureDir0700(configDir);
      return {
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: stateDir,
        XDG_CONFIG_HOME: configDir,
      };
    }
  }
}
