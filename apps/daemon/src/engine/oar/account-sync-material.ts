import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ensureDir0700 } from '@cairn/oar-runtime';
import { ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES, type AccountSyncRunnerFailure } from '@cairn/shared';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import { z } from 'zod';

export const CLAUDE_SYNC_TOKEN_FILE = 'oauth-token';
export const CLAUDE_SHARE_TOKEN_FILE = 'share-token';
const CLAUDE_TOKEN_PATTERN = /^sk-ant-oat01-[A-Za-z0-9_-]{20,400}$/;
const CLI_TIMEOUT_MS = 60_000;

export const accountSyncMaterialSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('devin-credentials'),
    toml: z
      .string()
      .min(1)
      .max(64 * 1024),
  }),
  z.object({
    kind: z.literal('opencode-auth'),
    export: z
      .string()
      .min(2)
      .max(200 * 1024),
  }),
  z.object({ kind: z.literal('claude-token'), token: z.string().regex(CLAUDE_TOKEN_PATTERN) }),
]);
export type AccountSyncMaterial = z.infer<typeof accountSyncMaterialSchema>;

export const accountSyncBundleSchema = z.object({
  v: z.literal(1),
  label: z.string().min(1).max(120),
  identity: z.string().min(1).max(200).optional(),
  material: accountSyncMaterialSchema,
});
export type AccountSyncBundle = z.infer<typeof accountSyncBundleSchema>;

export const SYNC_MATERIAL_OF = {
  devin: 'devin-credentials',
  opencode: 'opencode-auth',
  claude: 'claude-token',
} as const satisfies Record<string, AccountSyncMaterial['kind']>;
export type SyncableVendor = keyof typeof SYNC_MATERIAL_OF;

export function isSyncableVendor(vendor: string): vendor is SyncableVendor {
  return Object.hasOwn(SYNC_MATERIAL_OF, vendor);
}

export class AccountSyncError extends Error {
  constructor(readonly failure: AccountSyncRunnerFailure) {
    super(`account sync ${failure}`);
  }
}

export function isClaudeSyncToken(value: string): boolean {
  return CLAUDE_TOKEN_PATTERN.test(value);
}

function insideOrEqual(root: string, candidate: string): boolean {
  const fold = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  return fold(candidate) === fold(root) || fold(candidate).startsWith(`${fold(root)}${sep}`);
}

export function writeSecretInsideAccount(accountDir: string, filePath: string, data: string): void {
  const rel = relative(accountDir, filePath);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new AccountSyncError('check-failed');
  }
  ensureDir0700(accountDir);
  const realRoot = realpathSync(accountDir);
  ensureDir0700(dirname(filePath));
  if (!insideOrEqual(realRoot, realpathSync(dirname(filePath)))) {
    throw new AccountSyncError('check-failed');
  }
  try {
    if (lstatSync(filePath).isSymbolicLink()) throw new AccountSyncError('check-failed');
  } catch (error) {
    if (error instanceof AccountSyncError) throw error;
  }
  const tmpPath = join(dirname(filePath), `.sync-${process.pid}-${randomBytes(6).toString('hex')}`);
  writeFileSync(tmpPath, data, { mode: 0o600, flag: 'wx' });
  try {
    chmodPosixSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

function runCli(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  input?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      [...args],
      {
        env: { ...env },
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES,
        windowsHide: true,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

export async function exportOpencodeAuth(
  command: string,
  env: Readonly<Record<string, string>>,
): Promise<string> {
  let out: string;
  try {
    out = await runCli(command, ['auth', 'export', '--standalone'], env);
  } catch {
    throw new AccountSyncError('runner-outdated');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new AccountSyncError('check-failed');
  }
  if (!Array.isArray(parsed)) throw new AccountSyncError('check-failed');
  if (parsed.length === 0) throw new AccountSyncError('source-signed-out');
  return out;
}

export async function importOpencodeAuth(
  command: string,
  env: Readonly<Record<string, string>>,
  exported: string,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(exported);
  } catch {
    throw new AccountSyncError('check-failed');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new AccountSyncError('check-failed');
  try {
    await runCli(command, ['auth', 'import', '--standalone'], env, exported);
  } catch {
    throw new AccountSyncError('runner-outdated');
  }
}
