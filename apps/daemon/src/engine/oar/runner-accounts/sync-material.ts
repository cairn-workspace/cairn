import { readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
  type AccountEnvOptions,
  accountDirFor,
  accountProbeEnvFor,
  ensureDir0700,
} from '@cairn/oar-runtime';
import type { MachineAccountEntry } from '@cairn/shared';
import {
  type AccountSyncBundle,
  AccountSyncError,
  type AccountSyncMaterial,
  CLAUDE_SHARE_TOKEN_FILE,
  CLAUDE_SYNC_TOKEN_FILE,
  exportOpencodeAuth,
  importOpencodeAuth,
  isClaudeSyncToken,
  isSyncableVendor,
  SYNC_MATERIAL_OF,
  type SyncableVendor,
  writeSecretInsideAccount,
} from '../account-sync-material.js';
import { devinCredentialsPathForEnv, holdsDevinCliKey } from './probe.js';
import { ACCOUNT_ID_PATTERN, removeAccountDirInsideStore } from './storage.js';
import type {
  AccountChangeEvent,
  RunnerAccountVendor,
  StoredAccountMeta,
  StoredVendorState,
} from './types.js';

export interface AccountSyncContext {
  home: string;
  vendors: Record<RunnerAccountVendor, StoredVendorState>;
  accountEnvOptions: () => AccountEnvOptions | undefined;
  accountProbeEnv: (vendor: RunnerAccountVendor, accountId: string) => Record<string, string>;
  vendorEnvFor: (vendor: RunnerAccountVendor) => Record<string, string>;
  installedCommand: (vendor: RunnerAccountVendor) => Promise<string | null>;
  saveState: () => void;
  resetAccountProbeCache: (vendor: RunnerAccountVendor, accountId: string) => void;
  probeAccount: (
    vendor: RunnerAccountVendor,
    meta: StoredAccountMeta,
  ) => Promise<MachineAccountEntry>;
  notifyChange: (event: AccountChangeEvent) => void;
}

function readClaudeTokenFile(home: string, accountId: string, file: string): string | undefined {
  try {
    const token = readFileSync(join(accountDirFor(home, 'claude', accountId), file), 'utf8').trim();
    return isClaudeSyncToken(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

export function syncedTokenEnvForAccount(
  home: string,
  vendor: RunnerAccountVendor,
  accountId: string,
): Record<string, string> {
  if (vendor !== 'claude') return {};
  const token = readClaudeTokenFile(home, accountId, CLAUDE_SYNC_TOKEN_FILE);
  return token === undefined ? {} : { CLAUDE_CODE_OAUTH_TOKEN: token };
}

function syncAccountDir(home: string, vendor: RunnerAccountVendor, accountId: string): string {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new AccountSyncError('check-failed');
  const root = join(home, 'accounts', vendor);
  const dir = accountDirFor(home, vendor, accountId);
  ensureDir0700(root);
  ensureDir0700(dir);
  if (!realpathSync(dir).startsWith(`${realpathSync(root)}${sep}`)) {
    throw new AccountSyncError('check-failed');
  }
  return dir;
}

export function keepClaudeShareTokenForAccount(
  ctx: AccountSyncContext,
  accountId: string,
  token: string,
): void {
  if (!isClaudeSyncToken(token) || ctx.vendors.claude.accounts[accountId] === undefined) {
    throw new AccountSyncError('source-signed-out');
  }
  const dir = syncAccountDir(ctx.home, 'claude', accountId);
  writeSecretInsideAccount(dir, join(dir, CLAUDE_SHARE_TOKEN_FILE), `${token}\n`);
}

async function readSyncMaterial(
  ctx: AccountSyncContext,
  vendor: SyncableVendor,
  accountId: string,
  env: Record<string, string>,
): Promise<AccountSyncMaterial> {
  if (vendor === 'claude') {
    const token =
      readClaudeTokenFile(ctx.home, accountId, CLAUDE_SHARE_TOKEN_FILE) ??
      readClaudeTokenFile(ctx.home, accountId, CLAUDE_SYNC_TOKEN_FILE);
    if (token === undefined) throw new AccountSyncError('source-signed-out');
    return { kind: 'claude-token', token };
  }
  if (vendor === 'devin') {
    let toml: string;
    try {
      toml = readFileSync(devinCredentialsPathForEnv(env), 'utf8');
    } catch {
      throw new AccountSyncError('source-signed-out');
    }
    if (!holdsDevinCliKey(toml)) throw new AccountSyncError('source-signed-out');
    return { kind: 'devin-credentials', toml };
  }
  const command = await ctx.installedCommand('opencode');
  if (command === null) throw new AccountSyncError('source-signed-out');
  return { kind: 'opencode-auth', export: await exportOpencodeAuth(command, env) };
}

export async function exportAccountForSync(
  ctx: AccountSyncContext,
  vendor: RunnerAccountVendor,
  accountId: string,
): Promise<AccountSyncBundle> {
  if (!isSyncableVendor(vendor)) throw new AccountSyncError('check-failed');
  const meta = ctx.vendors[vendor].accounts[accountId];
  if (meta === undefined) throw new AccountSyncError('source-signed-out');
  const env = { ...ctx.vendorEnvFor(vendor), ...ctx.accountProbeEnv(vendor, accountId) };
  const material = await readSyncMaterial(ctx, vendor, accountId, env);
  return {
    v: 1,
    label: meta.label.slice(0, 120),
    ...(meta.lastIdentity !== undefined ? { identity: meta.lastIdentity.slice(0, 200) } : {}),
    material,
  };
}

async function writeSyncMaterial(
  ctx: AccountSyncContext,
  vendor: SyncableVendor,
  dir: string,
  env: Record<string, string>,
  material: AccountSyncMaterial,
): Promise<void> {
  if (material.kind === 'claude-token') {
    writeSecretInsideAccount(dir, join(dir, CLAUDE_SYNC_TOKEN_FILE), `${material.token}\n`);
    return;
  }
  if (material.kind === 'devin-credentials') {
    writeSecretInsideAccount(dir, devinCredentialsPathForEnv(env), material.toml);
    return;
  }
  const command = await ctx.installedCommand(vendor);
  if (command === null) throw new AccountSyncError('check-failed');
  await importOpencodeAuth(command, { ...ctx.vendorEnvFor(vendor), ...env }, material.export);
}

function forgetSyncedAccount(
  ctx: AccountSyncContext,
  vendor: RunnerAccountVendor,
  accountId: string,
): void {
  const cur = ctx.vendors[vendor];
  if (cur.accounts[accountId] !== undefined) {
    const { [accountId]: _dropped, ...accounts } = cur.accounts;
    const order = cur.order.filter((id) => id !== accountId);
    ctx.vendors[vendor] = {
      ...cur,
      accounts,
      order,
      activeAccountId: cur.activeAccountId === accountId ? (order[0] ?? null) : cur.activeAccountId,
    };
    ctx.saveState();
  }
  removeAccountDirInsideStore(ctx.home, vendor, accountId);
  ctx.resetAccountProbeCache(vendor, accountId);
}

export async function importAccountFromSync(
  ctx: AccountSyncContext,
  vendor: RunnerAccountVendor,
  accountId: string,
  bundle: AccountSyncBundle,
): Promise<void> {
  if (!isSyncableVendor(vendor) || bundle.material.kind !== SYNC_MATERIAL_OF[vendor]) {
    throw new AccountSyncError('check-failed');
  }
  if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new AccountSyncError('check-failed');
  const existing = ctx.vendors[vendor].accounts[accountId];
  if (existing?.system === true) throw new AccountSyncError('check-failed');
  const fresh = existing === undefined;
  try {
    const dir = syncAccountDir(ctx.home, vendor, accountId);
    const env = accountProbeEnvFor(ctx.home, vendor, accountId, ctx.accountEnvOptions());
    await writeSyncMaterial(ctx, vendor, dir, env, bundle.material);
    if (fresh) {
      const cur = ctx.vendors[vendor];
      const meta: StoredAccountMeta = {
        id: accountId,
        label: bundle.label,
        paused: false,
        ...(bundle.identity !== undefined ? { lastIdentity: bundle.identity } : {}),
      };
      ctx.vendors[vendor] = {
        ...cur,
        activeAccountId: cur.activeAccountId ?? accountId,
        order: [...cur.order, accountId],
        accounts: { ...cur.accounts, [accountId]: meta },
      };
      ctx.saveState();
    } else {
      ctx.resetAccountProbeCache(vendor, accountId);
    }
    const meta = ctx.vendors[vendor].accounts[accountId];
    if (meta === undefined) throw new AccountSyncError('check-failed');
    const entry = await ctx.probeAccount(vendor, meta);
    if (entry.state !== 'signed-in' && entry.state !== 'limited') {
      throw new AccountSyncError('check-failed');
    }
  } catch (error) {
    if (fresh) forgetSyncedAccount(ctx, vendor, accountId);
    throw error instanceof AccountSyncError ? error : new AccountSyncError('check-failed');
  }
  ctx.notifyChange({ kind: 'mutation', vendor });
}
