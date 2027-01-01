import { randomBytes } from 'node:crypto';
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { accountDirFor, ensureDir0700 } from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountSuspension,
  accountIdIdentity,
  type ModelHolds,
  modelHoldsSchema,
  normalizeModelHoldKey,
  parseHttpsUrl,
  type QuotaGroup,
  type QuotaGroupHolds,
  quotaGroupHoldsSchema,
} from '@cairn/shared';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import {
  CLAUDE_STRIPPED_ENV_KEYS,
  CODEBUDDY_STRIPPED_ENV_KEYS,
  type PersistedAccountsFile,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from './types.js';

export function writeJsonAtomic0600(filePath: string, value: unknown): void {
  ensureDir0700(join(filePath, '..'));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodPosixSync(tmpPath, 0o600);
  } catch (err) {
    console.warn('[runner-accounts] failed to chmod 0600 on temp file', {
      tmpPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  renameSync(tmpPath, filePath);
}

const LEGACY_SYSTEM_ACCOUNT_ID = 'system';

export function defaultVendorState(): StoredVendorState {
  return {
    activeAccountId: null,
    order: [],
    accounts: {},
  };
}

export function normalizeVendorState(raw: StoredVendorState | undefined): {
  state: StoredVendorState;
  migrated: boolean;
} {
  const base = raw ?? defaultVendorState();
  const accounts: Record<string, StoredAccountMeta> = {};
  let migrated = false;
  for (const [id, meta] of Object.entries(base.accounts ?? {})) {
    if (!id.trim()) continue;
    if (id === LEGACY_SYSTEM_ACCOUNT_ID) {
      migrated = true;
      continue;
    }
    accounts[id] = {
      id,
      ...(meta.system === true ? { system: true as const } : {}),
      label: typeof meta.label === 'string' && meta.label.trim() !== '' ? meta.label.trim() : id,
      paused: meta.paused === true,
      ...(typeof meta.limitedUntil === 'number' ? { limitedUntil: meta.limitedUntil } : {}),
      ...(typeof meta.cooldownUntil === 'number' ? { cooldownUntil: meta.cooldownUntil } : {}),
      ...(typeof meta.heldAt === 'number' ? { heldAt: meta.heldAt } : {}),
      ...(quotaGroupHoldsSchema.safeParse(meta.groupHolds).success && meta.groupHolds !== undefined
        ? { groupHolds: meta.groupHolds }
        : {}),
      ...(modelHoldsSchema.safeParse(meta.modelHolds).success && meta.modelHolds !== undefined
        ? { modelHolds: meta.modelHolds }
        : {}),
      ...(typeof meta.lastIdentity === 'string' && meta.lastIdentity.trim() !== ''
        ? { lastIdentity: meta.lastIdentity.trim().slice(0, 200) }
        : {}),
      ...(typeof meta.lastPlan === 'string' && meta.lastPlan.trim() !== ''
        ? { lastPlan: meta.lastPlan.trim().slice(0, 64) }
        : {}),
      ...(storedSuspension(meta.suspended) !== undefined
        ? { suspended: storedSuspension(meta.suspended) }
        : {}),
    };
  }
  const orderSet = new Set<string>();
  const order: string[] = [];
  for (const id of base.order ?? []) {
    if (id !== LEGACY_SYSTEM_ACCOUNT_ID && accounts[id] !== undefined && !orderSet.has(id)) {
      orderSet.add(id);
      order.push(id);
    }
  }
  for (const id of Object.keys(accounts)) {
    if (!orderSet.has(id)) {
      orderSet.add(id);
      order.push(id);
    }
  }
  const rawActive =
    typeof base.activeAccountId === 'string' && base.activeAccountId !== LEGACY_SYSTEM_ACCOUNT_ID
      ? base.activeAccountId
      : null;
  const activeAccountId =
    rawActive !== null && accounts[rawActive] !== undefined ? rawActive : (order[0] ?? null);
  return {
    state: { activeAccountId, order, accounts },
    migrated,
  };
}

function pruneExpiredModelHolds(
  modelHolds: ModelHolds | undefined,
  now: number,
): ModelHolds | undefined {
  if (modelHolds === undefined) return undefined;
  const next: ModelHolds = {};
  for (const [key, entry] of Object.entries(modelHolds)) {
    const lim =
      typeof entry.limitedUntil === 'number' && entry.limitedUntil > now
        ? entry.limitedUntil
        : undefined;
    const cool =
      typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now
        ? entry.cooldownUntil
        : undefined;
    if (lim === undefined && cool === undefined) continue;
    next[key] = {
      ...(lim !== undefined ? { limitedUntil: lim } : {}),
      ...(cool !== undefined ? { cooldownUntil: cool } : {}),
      ...(entry.heldAt !== undefined ? { heldAt: entry.heldAt } : {}),
    };
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function patchedQuotaHolds(
  existing: StoredAccountMeta,
  patch: {
    limitedUntil?: number | null;
    cooldownUntil?: number | null;
    quotaGroup?: QuotaGroup;
    model?: string;
  },
  now: number,
): Pick<
  StoredAccountMeta,
  'limitedUntil' | 'cooldownUntil' | 'heldAt' | 'groupHolds' | 'modelHolds'
> {
  const apply = (current: number | undefined, incoming: number | null | undefined) =>
    incoming === null ? undefined : (incoming ?? current);
  const group = patch.quotaGroup;
  const modelKey =
    group === undefined && typeof patch.model === 'string' && patch.model.trim() !== ''
      ? normalizeModelHoldKey(patch.model)
      : undefined;
  const target =
    group !== undefined
      ? (existing.groupHolds?.[group] ?? {})
      : modelKey !== undefined
        ? (existing.modelHolds?.[modelKey] ?? {})
        : existing;
  const limitedUntil = apply(target.limitedUntil, patch.limitedUntil);
  const cooldownUntil = apply(target.cooldownUntil, patch.cooldownUntil);
  const setsHold =
    typeof patch.limitedUntil === 'number' || typeof patch.cooldownUntil === 'number';
  const heldAt = setsHold ? now : target.heldAt;
  const hold = {
    ...(limitedUntil !== undefined ? { limitedUntil } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(heldAt !== undefined && (limitedUntil !== undefined || cooldownUntil !== undefined)
      ? { heldAt }
      : {}),
  };
  if (group === undefined && modelKey === undefined) {
    const prunedModels = pruneExpiredModelHolds(existing.modelHolds, now);
    return {
      ...hold,
      ...(existing.groupHolds !== undefined ? { groupHolds: existing.groupHolds } : {}),
      ...(prunedModels !== undefined ? { modelHolds: prunedModels } : {}),
    };
  }
  if (modelKey !== undefined) {
    const nextModels: ModelHolds = { ...(pruneExpiredModelHolds(existing.modelHolds, now) ?? {}) };
    if (Object.keys(hold).length === 0) delete nextModels[modelKey];
    else nextModels[modelKey] = hold;
    return {
      ...(existing.limitedUntil !== undefined ? { limitedUntil: existing.limitedUntil } : {}),
      ...(existing.cooldownUntil !== undefined ? { cooldownUntil: existing.cooldownUntil } : {}),
      ...(existing.heldAt !== undefined ? { heldAt: existing.heldAt } : {}),
      ...(existing.groupHolds !== undefined ? { groupHolds: existing.groupHolds } : {}),
      ...(Object.keys(nextModels).length > 0 ? { modelHolds: nextModels } : {}),
    };
  }
  const groupHolds: QuotaGroupHolds = { ...existing.groupHolds };
  if (group !== undefined) {
    if (Object.keys(hold).length === 0) delete groupHolds[group];
    else groupHolds[group] = hold;
  }
  const prunedModels = pruneExpiredModelHolds(existing.modelHolds, now);
  return {
    ...(existing.limitedUntil !== undefined ? { limitedUntil: existing.limitedUntil } : {}),
    ...(existing.cooldownUntil !== undefined ? { cooldownUntil: existing.cooldownUntil } : {}),
    ...(existing.heldAt !== undefined ? { heldAt: existing.heldAt } : {}),
    ...(Object.keys(groupHolds).length > 0 ? { groupHolds } : {}),
    ...(prunedModels !== undefined ? { modelHolds: prunedModels } : {}),
  };
}

export function sameIdentity(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const left = a.trim().toLowerCase();
  return left !== '' && left === b.trim().toLowerCase();
}

export function isHostLogin(
  vendor: RunnerAccountVendor,
  hostIdentity: string | undefined,
  meta: StoredAccountMeta,
): boolean {
  if (hostIdentity !== undefined) {
    return sameIdentity(hostIdentity, meta.lastIdentity ?? meta.label);
  }
  return meta.lastIdentity === undefined && meta.label === ACCOUNT_VENDOR_NAMES[vendor];
}

export function storedSuspension(raw: unknown): AccountSuspension | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const appealUrl = parseHttpsUrl((raw as { appealUrl?: unknown }).appealUrl)?.href;
  return appealUrl === undefined ? {} : { appealUrl };
}

export const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function unlinkSymlinksInsideDir(rootDir: string): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        unlinkSync(fullPath);
      } catch (err) {
        console.warn('[runner-accounts] failed to unlink symlink', {
          fullPath,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (entry.isDirectory()) {
      unlinkSymlinksInsideDir(fullPath);
    }
  }
}

export function removeAccountDirInsideStore(
  home: string,
  vendor: RunnerAccountVendor,
  accountId: string,
): boolean {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) return false;
  const dir = accountDirFor(home, vendor, accountId);
  try {
    lstatSync(dir);
  } catch {
    return false;
  }
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = realpathSync(join(home, 'accounts', vendor));
    realDir = realpathSync(dir);
  } catch {
    return false;
  }
  const rootCmp = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const dirCmp = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  if (dirCmp === rootCmp || !dirCmp.startsWith(`${rootCmp}${sep}`)) return false;
  unlinkSymlinksInsideDir(realDir);
  try {
    rmSync(realDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    return false;
  }
  return true;
}

export function stripEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform === 'win32') {
    const upperToCanonical = new Map<string, string>();
    for (const key of keys) {
      upperToCanonical.set(key.toUpperCase(), key);
    }
    const matchedCanonical = new Set<string>();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      const canonical = upperToCanonical.get(key.toUpperCase());
      if (canonical !== undefined) {
        matchedCanonical.add(canonical);
        continue;
      }
      out[key] = value;
    }
    for (const canonical of matchedCanonical) {
      out[canonical] = '';
    }
    return out;
  }
  const stripped = new Set<string>(keys);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (stripped.has(key)) {
      out[key] = '';
      continue;
    }
    out[key] = value;
  }
  return out;
}

const VENDOR_API_KEY_ENV_STRIPS: Partial<Record<RunnerAccountVendor, readonly string[]>> = {
  cursor: ['CURSOR_API_KEY'],
  qwen: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY'],
  kimi: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  'minimax-code': ['MINIMAX_API_KEY'],
  qoder: ['QODER_API_KEY'],
  factory: ['FACTORY_API_KEY'],
};

export function baseVendorProbeEnv(
  vendor: RunnerAccountVendor,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (vendor === 'claude') return stripEnvKeys(env, CLAUDE_STRIPPED_ENV_KEYS, platform);
  if (vendor === 'codebuddy') return stripEnvKeys(env, CODEBUDDY_STRIPPED_ENV_KEYS, platform);
  const extraStrip = VENDOR_API_KEY_ENV_STRIPS[vendor];
  if (extraStrip !== undefined) return stripEnvKeys(env, extraStrip, platform);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function accountDisplayName(
  account: { displayName?: string; plan?: string } | undefined,
): string | undefined {
  const name = account?.displayName?.trim();
  return name !== undefined &&
    name !== '' &&
    name.toLowerCase() !== account?.plan?.trim().toLowerCase()
    ? name
    : undefined;
}

export function accountIdIdentityOf(
  account: { accountId?: string } | undefined,
): string | undefined {
  const id = account?.accountId?.trim();
  return id === undefined || id === '' ? undefined : accountIdIdentity(id);
}

export function withoutLastIdentity<T extends { lastIdentity?: string }>(
  meta: T,
): Omit<T, 'lastIdentity'> {
  const { lastIdentity: _dropped, ...rest } = meta;
  return rest;
}

export function loadPersistedVendors(statePath: string): {
  vendors: Record<RunnerAccountVendor, StoredVendorState>;
  migrated: boolean;
} {
  const vendors = {} as Record<RunnerAccountVendor, StoredVendorState>;
  let migrated = false;
  let parsed: Partial<PersistedAccountsFile> = {};
  if (existsSync(statePath)) {
    try {
      const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<PersistedAccountsFile>;
      if (raw && typeof raw === 'object') parsed = raw;
    } catch (error) {
      console.warn(
        `[cairn-daemon] runner-accounts: failed to load persisted vendor state (${error instanceof Error ? error.message : String(error)}); falling back to empty defaults`,
      );
    }
  }
  for (const vendor of RUNNER_ACCOUNT_VENDORS) {
    const normalized = normalizeVendorState(parsed.vendors?.[vendor]);
    vendors[vendor] = normalized.state;
    if (normalized.migrated) migrated = true;
  }
  return { vendors, migrated };
}

export function savePersistedVendors(
  statePath: string,
  vendors: Record<RunnerAccountVendor, StoredVendorState>,
): void {
  const payload: PersistedAccountsFile = { version: 1, vendors };
  writeJsonAtomic0600(statePath, payload);
}
