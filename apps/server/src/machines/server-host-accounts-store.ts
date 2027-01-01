import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  accountRoutingModeSchema,
  normalizeAccountRoutingMode,
  type ProviderModel,
} from '@cairn/shared';
import type {
  ServerHostVendor,
  StoredAccountMeta,
  StoredVendorState,
} from './server-host-accounts-types.js';
import { SERVER_VENDOR_CATALOG } from './server-host-accounts-types.js';

function warnHostAccountReadError(filePath: string, err: unknown): void {
  const code =
    err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  if (code === 'ENOENT') return;
  const detail = err instanceof Error ? err.message : String(err);
  console.warn(`[server-host-accounts-store] read JSON (${filePath}) failed: ${detail}`);
}

export function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  chmodSync(dirPath, 0o700);
}

export function writeJsonAtomic0600(filePath: string, value: unknown): void {
  ensureDir0700(dirname(filePath));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

export interface CachedJsonFile {
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly safeToReuse: boolean;
  readonly record: Record<string, unknown>;
}

export function readJsonRecord(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (err) {
    warnHostAccountReadError(filePath, err);
  }
  return {};
}

export const LEGACY_SYSTEM_ACCOUNT_ID = 'system';

export function defaultVendorState(): StoredVendorState {
  return {
    activeAccountId: null,
    order: [],
    accounts: {},
  };
}

export function normalizeVendorState(
  raw: StoredVendorState | undefined,
  legacyMigrate?: {
    vendor: ServerHostVendor;
    rootDir: string;
    now: number;
  },
): { state: StoredVendorState; migrated: boolean } {
  const base = raw ?? defaultVendorState();
  const accounts: Record<string, StoredAccountMeta> = {};
  let migrated = false;
  let legacySystemMeta: StoredAccountMeta | undefined;

  if (base.accounts && typeof base.accounts === 'object') {
    for (const [id, entry] of Object.entries(base.accounts)) {
      if (!entry || typeof entry !== 'object') continue;
      if (id === LEGACY_SYSTEM_ACCOUNT_ID) {
        migrated = true;
        legacySystemMeta = {
          id,
          label:
            typeof entry.label === 'string' &&
            entry.label.trim() !== '' &&
            entry.label.trim() !== '系统默认'
              ? entry.label.trim()
              : '',
          ...(typeof entry.identity === 'string' && entry.identity.trim() !== ''
            ? { identity: entry.identity.trim() }
            : {}),
          paused: Boolean(entry.paused),
          ...(typeof entry.limitedUntil === 'number' ? { limitedUntil: entry.limitedUntil } : {}),
          ...(typeof entry.cooldownUntil === 'number'
            ? { cooldownUntil: entry.cooldownUntil }
            : {}),
        };
        continue;
      }
      accounts[id] = {
        id,
        label:
          typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim() : id,
        ...(typeof entry.identity === 'string' && entry.identity.trim() !== ''
          ? { identity: entry.identity.trim() }
          : {}),
        paused: Boolean(entry.paused),
        ...(typeof entry.limitedUntil === 'number' ? { limitedUntil: entry.limitedUntil } : {}),
        ...(typeof entry.cooldownUntil === 'number' ? { cooldownUntil: entry.cooldownUntil } : {}),
      };
    }
  }

  let migratedAccountId: string | null = null;
  if (legacyMigrate !== undefined) {
    const legacyDir = join(legacyMigrate.rootDir, legacyMigrate.vendor, LEGACY_SYSTEM_ACCOUNT_ID);
    const legacyAuthPath = join(legacyDir, 'auth.json');
    if (existsSync(legacyDir)) {
      const piProviderId = SERVER_VENDOR_CATALOG[legacyMigrate.vendor].piProviderId;
      const parsedAuth = readJsonRecord(legacyAuthPath);
      if (isStoredEntryConfigured(parsedAuth[piProviderId], legacyMigrate.now)) {
        const newId = `acct_${randomBytes(6).toString('hex')}`;
        const newDir = join(legacyMigrate.rootDir, legacyMigrate.vendor, newId);
        renameSync(legacyDir, newDir);
        const label =
          legacySystemMeta?.identity ||
          legacySystemMeta?.label ||
          SERVER_VENDOR_CATALOG[legacyMigrate.vendor].label;
        accounts[newId] = {
          id: newId,
          label,
          ...(legacySystemMeta?.identity !== undefined
            ? { identity: legacySystemMeta.identity }
            : {}),
          paused: legacySystemMeta?.paused ?? false,
          ...(legacySystemMeta?.limitedUntil !== undefined
            ? { limitedUntil: legacySystemMeta.limitedUntil }
            : {}),
          ...(legacySystemMeta?.cooldownUntil !== undefined
            ? { cooldownUntil: legacySystemMeta.cooldownUntil }
            : {}),
        };
        migratedAccountId = newId;
        migrated = true;
      } else {
        rmSync(legacyDir, { recursive: true, force: true });
        migrated = true;
      }
    }
  }

  const seen = new Set<string>();
  const order: string[] = [];
  for (const id of [
    ...(Array.isArray(base.order)
      ? base.order.map((item) => (item === LEGACY_SYSTEM_ACCOUNT_ID ? migratedAccountId : item))
      : []),
    ...(migratedAccountId !== null ? [migratedAccountId] : []),
    ...Object.keys(accounts),
  ]) {
    if (typeof id === 'string' && accounts[id] !== undefined && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  const rawActive =
    base.activeAccountId === LEGACY_SYSTEM_ACCOUNT_ID ? migratedAccountId : base.activeAccountId;
  const activeAccountId =
    typeof rawActive === 'string' && accounts[rawActive] !== undefined
      ? rawActive
      : (order[0] ?? null);
  const rawRoutingMode =
    typeof base.routingMode === 'string'
      ? normalizeAccountRoutingMode(base.routingMode)
      : base.routingMode;
  const parsedRoutingMode = accountRoutingModeSchema.safeParse(rawRoutingMode);
  return {
    state: {
      activeAccountId,
      order,
      accounts,
      ...(parsedRoutingMode.success ? { routingMode: parsedRoutingMode.data } : {}),
    },
    migrated,
  };
}

export function isStoredEntryConfigured(
  entry: unknown,
  now: number,
): entry is Record<string, unknown> {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const rec = entry as Record<string, unknown>;
  if (rec.type === 'oauth') {
    if (typeof rec.access !== 'string' || rec.access === '') return false;
    const hasRefresh = typeof rec.refresh === 'string' && rec.refresh !== '';
    if (!hasRefresh && typeof rec.expires === 'number' && rec.expires <= now) return false;
    return true;
  }
  if (rec.type === 'api_key') {
    return typeof rec.key === 'string' && rec.key !== '';
  }
  return false;
}

export function parseOverrideModels(raw: unknown): ProviderModel[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const models: ProviderModel[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (typeof m.id !== 'string' || m.id.trim() === '') continue;
    const id = m.id.trim();
    const name = typeof m.name === 'string' && m.name.trim() !== '' ? m.name.trim() : id;
    models.push({ id, name });
  }
  return models.length > 0 ? models : null;
}
