import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type AccountEnvOptions, accountProbeEnvFor, ensureDir0700 } from '@cairn/oar-runtime';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import { exportOpencodeAuth, importOpencodeAuth } from '../account-sync-material.js';
import { baseVendorProbeEnv } from './storage.js';
import type { RunnerAccountVendor } from './types.js';

export interface CopyOpencodeHostAuthInput {
  readonly home: string;
  readonly accountId: string;
  readonly platform: NodeJS.Platform;
  readonly accountEnvOptions?: AccountEnvOptions | undefined;
  readonly installedCommand?: ((vendor: RunnerAccountVendor) => Promise<string | null>) | undefined;
  readonly hostEnv?: Readonly<Record<string, string>> | undefined;
  readonly exportAuth?: typeof exportOpencodeAuth | undefined;
  readonly importAuth?: typeof importOpencodeAuth | undefined;
}

function resolveOpencodeDataDir(env: Readonly<Record<string, string | undefined>>): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg !== undefined && xdg !== '') return join(xdg, 'opencode');
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, '.local', 'share', 'opencode');
}

export async function copyOpencodeHostAuthToAccount(
  input: CopyOpencodeHostAuthInput,
): Promise<boolean> {
  const targetEnv = accountProbeEnvFor(
    input.home,
    'opencode',
    input.accountId,
    input.accountEnvOptions,
  );
  const hostEnv = input.hostEnv ?? baseVendorProbeEnv('opencode', process.env, input.platform);
  const exportFn = input.exportAuth ?? exportOpencodeAuth;
  const importFn = input.importAuth ?? importOpencodeAuth;

  if (input.installedCommand !== undefined) {
    try {
      const command = await input.installedCommand('opencode');
      if (command !== null) {
        const exported = await exportFn(command, hostEnv);
        await importFn(command, { ...hostEnv, ...targetEnv }, exported);
        return true;
      }
    } catch {}
  }

  const hostAuthJson = join(resolveOpencodeDataDir(hostEnv), 'auth.json');
  const targetDataHome = targetEnv.XDG_DATA_HOME;
  if (targetDataHome === undefined || !existsSync(hostAuthJson)) return false;

  try {
    const raw = readFileSync(hostAuthJson, 'utf8');
    const targetDir = join(targetDataHome, 'opencode');
    ensureDir0700(targetDir);
    const targetAuthJson = join(targetDir, 'auth.json');
    writeFileSync(targetAuthJson, raw, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodPosixSync(targetAuthJson, 0o600);
    } catch {}
    return true;
  } catch {
    return false;
  }
}
