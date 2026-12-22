import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { type BigIntStats, chmodSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderLoginInteraction } from '@botiverse/oar';
import type {
  AccountLoginPayload,
  AccountState,
  AccountVendor,
  MachineAccountEntry,
  MachineAccountsCapabilities,
  MachineVendorAccounts,
  ProviderApi,
} from '@cairn/shared';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { builtinModelIds } from '../providers/provider-catalog.js';
import type { MachinePresenceFacet, TeamStreamHub } from '../system/events.js';

import {
  defaultPiProviderAuthFactory,
  isTerminal,
  toPayload,
} from './server-host-accounts-auth.js';

import {
  type CachedJsonFile,
  ensureDir0700,
  isStoredEntryConfigured,
  normalizeVendorState,
  parseOverrideModels,
  readJsonRecord,
  writeJsonAtomic0600,
} from './server-host-accounts-store.js';

import {
  type ActiveServerPiProvider,
  isServerHostMachineId,
  JSON_CACHE_RACILY_CLEAN_MS,
  type PersistedServerAccountsFile,
  type PiProviderAuthFactory,
  RATE_MAX_STARTS,
  RATE_WINDOW_MS,
  requireServerHostVendor,
  SERVER_HOST_MACHINE_ID,
  SERVER_HOST_VENDORS,
  SERVER_VENDOR_CATALOG,
  SESSION_TTL_MS,
  type ServerAccountsManagerOptions,
  type ServerHostVendor,
  type ServerLoginSession,
  type StoredAccountMeta,
  type StoredVendorState,
  serverVendorForPiProvider,
  TERMINAL_RETENTION_MS,
} from './server-host-accounts-types.js';

export {
  type ActiveServerPiProvider,
  isServerHostMachineId,
  type PiProviderAuthFactory,
  requireServerHostVendor,
  SERVER_HOST_MACHINE_ID,
  serverVendorForPiProvider,
};

export class ServerAccountsManager {
  private readonly rootDir: string;
  private readonly statePath: string;
  private readonly hub: TeamStreamHub | undefined;
  private readonly piProviderAuthFactory: PiProviderAuthFactory;
  private readonly onAccountsChanged: (() => void) | undefined;
  private readonly now: () => number;
  private deviceId: string;
  private vendors: Record<ServerHostVendor, StoredVendorState>;
  private readonly sessionsById = new Map<string, ServerLoginSession>();
  private readonly rateWindows = new Map<string, number[]>();
  private readonly jsonFileCache = new Map<string, CachedJsonFile>();

  constructor(options: ServerAccountsManagerOptions) {
    this.rootDir = join(options.dataDir, 'server-accounts');
    this.statePath = join(this.rootDir, 'state.json');
    this.hub = options.hub;
    this.piProviderAuthFactory = options.piProviderAuthFactory ?? defaultPiProviderAuthFactory;
    this.onAccountsChanged = options.onAccountsChanged;
    this.now = options.now ?? nowMs;
    const loaded = this.loadState();
    this.deviceId = loaded.deviceId;
    this.vendors = loaded.vendors;
    if (loaded.migrated) {
      this.saveState();
    }
  }

  private loadState(): {
    deviceId: string;
    vendors: Record<ServerHostVendor, StoredVendorState>;
    migrated: boolean;
  } {
    let parsed: PersistedServerAccountsFile | undefined;
    if (existsSync(this.statePath)) {
      try {
        const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedServerAccountsFile;
        if (raw && typeof raw === 'object' && raw.vendors && typeof raw.vendors === 'object') {
          parsed = raw;
        }
      } catch {
        // Corrupt state falls back cleanly to empty managed accounts.
      }
    }
    const deviceId =
      typeof parsed?.deviceId === 'string' && parsed.deviceId.trim() !== ''
        ? parsed.deviceId.trim()
        : randomUUID();
    const now = this.now();
    const codex = normalizeVendorState(parsed?.vendors?.codex, {
      vendor: 'codex',
      rootDir: this.rootDir,
      now,
    });
    const xai = normalizeVendorState(parsed?.vendors?.xai, {
      vendor: 'xai',
      rootDir: this.rootDir,
      now,
    });
    const copilot = normalizeVendorState(parsed?.vendors?.copilot, {
      vendor: 'copilot',
      rootDir: this.rootDir,
      now,
    });
    return {
      deviceId,
      vendors: {
        codex: codex.state,
        xai: xai.state,
        copilot: copilot.state,
      },
      migrated: codex.migrated || xai.migrated || copilot.migrated,
    };
  }

  private saveState(): void {
    const payload: PersistedServerAccountsFile = {
      version: 1,
      deviceId: this.deviceId,
      vendors: this.vendors,
    };
    writeJsonAtomic0600(this.statePath, payload);
  }

  private accountDir(vendor: ServerHostVendor, accountId: string): string {
    return join(this.rootDir, vendor, accountId);
  }

  private accountPaths(
    vendor: ServerHostVendor,
    accountId: string,
  ): { authPath: string; modelsPath: string } {
    const dir = this.accountDir(vendor, accountId);
    return {
      authPath: join(dir, 'auth.json'),
      modelsPath: join(dir, 'models.json'),
    };
  }

  private publishPresence(teamId: string): void {
    this.hub?.publish(teamId, () => ({
      type: 'machine_presence',
      machineId: SERVER_HOST_MACHINE_ID,
      online: true,
      facets: ['accounts'] satisfies MachinePresenceFacet[],
    }));
    this.hub?.publish(teamId, () => ({ type: 'chief.updated' }));
  }

  private publishLoginState(session: ServerLoginSession): void {
    if (this.hub === undefined) return;
    const payload = toPayload(session);
    this.hub.publish(session.teamId, () => ({
      type: 'account_login',
      ...payload,
    }));
  }

  private scheduleSessionCleanup(session: ServerLoginSession, ms: number): void {
    clearTimeout(session.ttlTimer);
    session.ttlTimer = setTimeout(() => {
      if (this.sessionsById.get(session.loginId) === session) {
        this.sessionsById.delete(session.loginId);
      }
    }, ms);
    session.ttlTimer.unref?.();
  }

  private claimRateWindow(teamId: string): void {
    const now = this.now();
    const key = `${teamId}:${SERVER_HOST_MACHINE_ID}`;
    const fresh = (this.rateWindows.get(key) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (fresh.length >= RATE_MAX_STARTS) {
      this.rateWindows.set(key, fresh);
      throw new HttpError(429, 'Too many account login attempts; try again in a minute.');
    }
    fresh.push(now);
    this.rateWindows.set(key, fresh);
  }

  private readCachedJsonRecord(filePath: string): Record<string, unknown> {
    let st: BigIntStats;
    try {
      st = statSync(filePath, { bigint: true });
    } catch {
      this.jsonFileCache.delete(filePath);
      return {};
    }
    const cached = this.jsonFileCache.get(filePath);
    if (
      cached?.safeToReuse &&
      cached.ino === st.ino &&
      cached.size === st.size &&
      cached.mtimeNs === st.mtimeNs &&
      cached.ctimeNs === st.ctimeNs
    ) {
      return cached.record;
    }
    const record = readJsonRecord(filePath);
    const mtimeMs = Number(st.mtimeNs / 1_000_000n);
    const safeToReuse = Date.now() - mtimeMs >= JSON_CACHE_RACILY_CLEAN_MS;
    this.jsonFileCache.set(filePath, {
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      safeToReuse,
      record,
    });
    return record;
  }

  private invalidateAccountFiles(vendor: ServerHostVendor, accountId: string): void {
    const paths = this.accountPaths(vendor, accountId);
    this.jsonFileCache.delete(paths.authPath);
    this.jsonFileCache.delete(paths.modelsPath);
  }

  private isAccountConfiguredSync(
    vendor: ServerHostVendor,
    accountId: string,
    now: number = this.now(),
  ): boolean {
    const { authPath } = this.accountPaths(vendor, accountId);
    const parsed = this.readCachedJsonRecord(authPath);
    const piProviderId = SERVER_VENDOR_CATALOG[vendor].piProviderId;
    return isStoredEntryConfigured(parsed[piProviderId], now);
  }

  private ensureAccount(
    vendor: ServerHostVendor,
    accountId: string,
    label?: string,
    identity?: string,
  ): StoredAccountMeta {
    const cur = this.vendors[vendor];
    const existing = cur.accounts[accountId];
    if (existing !== undefined) {
      const next: StoredAccountMeta = {
        ...existing,
        ...(label !== undefined && label.trim() !== '' ? { label: label.trim() } : {}),
        ...(identity !== undefined && identity.trim() !== '' ? { identity: identity.trim() } : {}),
      };
      this.vendors[vendor] = {
        ...cur,
        accounts: { ...cur.accounts, [accountId]: next },
      };
      this.saveState();
      return next;
    }
    ensureDir0700(this.accountDir(vendor, accountId));
    const meta: StoredAccountMeta = {
      id: accountId,
      label: label?.trim() || identity?.trim() || accountId,
      ...(identity !== undefined && identity.trim() !== '' ? { identity: identity.trim() } : {}),
      paused: false,
    };
    const autoActivate =
      cur.activeAccountId === null || cur.accounts[cur.activeAccountId] === undefined;
    this.vendors[vendor] = {
      activeAccountId: autoActivate ? accountId : cur.activeAccountId,
      order: [...cur.order, accountId],
      accounts: { ...cur.accounts, [accountId]: meta },
    };
    this.saveState();
    return meta;
  }

  async snapshot(): Promise<MachineAccountsCapabilities> {
    const now = this.now();
    const out: Partial<Record<ServerHostVendor, MachineVendorAccounts>> = {};
    for (const vendor of SERVER_HOST_VENDORS) {
      const cur = this.vendors[vendor];
      const entries: MachineAccountEntry[] = [];
      for (const id of cur.order) {
        const meta = cur.accounts[id];
        if (meta === undefined) continue;
        const configured = this.isAccountConfiguredSync(vendor, meta.id, now);
        let state: AccountState = configured ? 'signed-in' : 'signed-out';
        if (state === 'signed-in' && meta.limitedUntil !== undefined && meta.limitedUntil > now) {
          state = 'limited';
        }
        entries.push({
          id: meta.id,
          label: meta.label,
          ...(meta.identity !== undefined ? { identity: meta.identity } : {}),
          state,
          paused: meta.paused,
          ...(meta.limitedUntil !== undefined ? { limitedUntil: meta.limitedUntil } : {}),
          ...(meta.cooldownUntil !== undefined ? { cooldownUntil: meta.cooldownUntil } : {}),
        });
      }
      out[vendor] = {
        activeAccountId: cur.activeAccountId,
        accounts: entries,
      };
    }
    return out;
  }

  startLogin(params: {
    teamId: string;
    vendor: AccountVendor;
    label?: string;
    accountId?: string;
    sessionTtlMs?: number;
  }): { loginId: string } {
    const vendor = requireServerHostVendor(params.vendor);
    const existingId = params.accountId?.trim();
    const isFresh = existingId === undefined || existingId === '';
    if (!isFresh && this.vendors[vendor].accounts[existingId] === undefined) {
      throw notFound(`Account ${existingId}`);
    }
    this.claimRateWindow(params.teamId);

    const loginId = newRecordId();
    const controller = new AbortController();
    const targetAccountId = isFresh ? `acct_${randomBytes(6).toString('hex')}` : existingId;
    const ttlTimer = setTimeout(() => {
      const active = this.sessionsById.get(loginId);
      if (active === undefined || isTerminal(active.state)) return;
      active.state = 'failed';
      active.error = 'Login timed out';
      active.controller.abort(new Error('Login timed out'));
      active.rejectCode?.(new Error('Login timed out'));
      if (isFresh) {
        rmSync(this.accountDir(vendor, targetAccountId), { recursive: true, force: true });
      }
      this.invalidateAccountFiles(vendor, targetAccountId);
      this.publishLoginState(active);
      this.scheduleSessionCleanup(active, TERMINAL_RETENTION_MS);
    }, params.sessionTtlMs ?? SESSION_TTL_MS);
    ttlTimer.unref?.();

    const session: ServerLoginSession = {
      loginId,
      teamId: params.teamId,
      vendor,
      state: 'starting',
      ttlTimer,
      controller,
    };
    this.sessionsById.set(loginId, session);
    this.publishLoginState(session);

    void this.runLoginFlow({
      session,
      vendor,
      targetAccountId,
      isFresh,
      ...(params.label !== undefined ? { label: params.label } : {}),
    });

    return { loginId };
  }

  private async runLoginFlow(args: {
    readonly session: ServerLoginSession;
    readonly vendor: ServerHostVendor;
    readonly targetAccountId: string;
    readonly isFresh: boolean;
    readonly label?: string;
  }): Promise<void> {
    const { session, vendor, targetAccountId, isFresh, label } = args;
    const accountDir = this.accountDir(vendor, targetAccountId);
    const cleanupFreshDir = () => {
      if (isFresh) {
        rmSync(accountDir, { recursive: true, force: true });
      }
      this.invalidateAccountFiles(vendor, targetAccountId);
    };
    ensureDir0700(accountDir);
    const paths = this.accountPaths(vendor, targetAccountId);
    const piProviderId = SERVER_VENDOR_CATALOG[vendor].piProviderId;

    const interaction: ProviderLoginInteraction = {
      signal: session.controller.signal,
      onEvent: (ev) => {
        if (isTerminal(session.state)) return;
        if (ev.kind === 'auth_url') {
          session.url = ev.url;
          if (session.state !== 'enter-code') session.state = 'open-url';
          this.publishLoginState(session);
        } else if (ev.kind === 'device_code') {
          session.url = ev.verificationUri;
          session.userCode = ev.userCode;
          if (session.state !== 'enter-code') session.state = 'open-url';
          this.publishLoginState(session);
        }
      },
      prompt: (prompt) =>
        new Promise<string>((resolve, reject) => {
          if (
            session.controller.signal.aborted ||
            prompt.signal?.aborted ||
            isTerminal(session.state)
          ) {
            reject(new Error('Login cancelled'));
            return;
          }
          const onAbort = () => {
            session.submitCode = undefined;
            session.rejectCode = undefined;
            reject(new Error('Login cancelled'));
          };
          session.controller.signal.addEventListener('abort', onAbort, { once: true });
          prompt.signal?.addEventListener('abort', onAbort, { once: true });
          session.submitCode = (code: string) => {
            session.controller.signal.removeEventListener('abort', onAbort);
            prompt.signal?.removeEventListener('abort', onAbort);
            session.submitCode = undefined;
            session.rejectCode = undefined;
            resolve(code);
          };
          session.rejectCode = (error: Error) => {
            session.controller.signal.removeEventListener('abort', onAbort);
            prompt.signal?.removeEventListener('abort', onAbort);
            session.submitCode = undefined;
            session.rejectCode = undefined;
            reject(error);
          };
          session.state = 'enter-code';
          this.publishLoginState(session);
        }),
    };

    try {
      const auth = await this.piProviderAuthFactory(paths);
      const status = await auth.login(piProviderId, 'oauth', interaction, {
        getDeviceId: () => this.deviceId,
        agentName: 'Cairn Coordinator',
      });
      if (session.controller.signal.aborted || isTerminal(session.state)) {
        cleanupFreshDir();
        if (!isTerminal(session.state)) {
          session.state = 'cancelled';
          this.publishLoginState(session);
          this.scheduleSessionCleanup(session, TERMINAL_RETENTION_MS);
        }
        return;
      }
      if (!status.configured) {
        cleanupFreshDir();
        session.state = 'failed';
        session.error = 'Provider credential was not stored after login.';
        this.publishLoginState(session);
        this.scheduleSessionCleanup(session, TERMINAL_RETENTION_MS);
        return;
      }
      if (existsSync(paths.authPath)) chmodSync(paths.authPath, 0o600);
      if (existsSync(paths.modelsPath)) chmodSync(paths.modelsPath, 0o600);
      this.invalidateAccountFiles(vendor, targetAccountId);
      const identity =
        status.label !== undefined && status.label !== 'OAuth' && status.label.trim() !== ''
          ? status.label.trim()
          : undefined;
      this.ensureAccount(vendor, targetAccountId, label, identity);
      session.state = 'completed';
      session.accountId = targetAccountId;
      this.publishLoginState(session);
      this.onAccountsChanged?.();
      this.publishPresence(session.teamId);
      this.scheduleSessionCleanup(session, TERMINAL_RETENTION_MS);
    } catch (err) {
      cleanupFreshDir();
      if (isTerminal(session.state)) return;
      if (session.controller.signal.aborted) {
        session.state = 'cancelled';
      } else {
        session.state = 'failed';
        session.error = err instanceof Error ? err.message : String(err);
      }
      this.publishLoginState(session);
      this.scheduleSessionCleanup(session, TERMINAL_RETENTION_MS);
    }
  }

  getLogin(params: { teamId: string; loginId: string }): AccountLoginPayload {
    const session = this.sessionsById.get(params.loginId);
    if (session === undefined || session.teamId !== params.teamId) {
      throw notFound('Account login session');
    }
    return toPayload(session);
  }

  submitLoginCode(params: { teamId: string; loginId: string; code: string }): {
    ok: true;
    loginId: string;
  } {
    const session = this.sessionsById.get(params.loginId);
    if (session === undefined || session.teamId !== params.teamId) {
      throw notFound('Account login session');
    }
    if (isTerminal(session.state)) {
      throw new HttpError(409, `Account login session already ${session.state}.`);
    }
    if (session.submitCode === undefined) {
      throw new HttpError(409, 'Account login session is not waiting for a verification code.');
    }
    session.submitCode(params.code);
    return { ok: true, loginId: params.loginId };
  }

  cancelLogin(params: { teamId: string; loginId: string }): {
    ok: true;
    loginId: string;
    state: AccountLoginPayload['state'];
  } {
    const session = this.sessionsById.get(params.loginId);
    if (session === undefined || session.teamId !== params.teamId) {
      throw notFound('Account login session');
    }
    if (!isTerminal(session.state)) {
      session.state = 'cancelled';
      session.controller.abort(new Error('Login cancelled'));
      session.rejectCode?.(new Error('Login cancelled'));
      this.publishLoginState(session);
      this.scheduleSessionCleanup(session, TERMINAL_RETENTION_MS);
    }
    return { ok: true, loginId: params.loginId, state: session.state };
  }

  setActive(
    teamId: string,
    rawVendor: AccountVendor,
    accountId: string,
  ): { ok: true; runningSessions: [] } {
    const vendor = requireServerHostVendor(rawVendor);
    const cur = this.vendors[vendor];
    if (cur.accounts[accountId] === undefined) {
      throw notFound(`Account ${accountId}`);
    }
    if (cur.activeAccountId !== accountId) {
      this.vendors[vendor] = { ...cur, activeAccountId: accountId };
      this.saveState();
      this.onAccountsChanged?.();
      this.publishPresence(teamId);
    }
    return { ok: true, runningSessions: [] };
  }

  patchAccount(
    teamId: string,
    rawVendor: AccountVendor,
    accountId: string,
    patch: { label?: string; paused?: boolean },
  ): { ok: true } {
    const vendor = requireServerHostVendor(rawVendor);
    const cur = this.vendors[vendor];
    const existing = cur.accounts[accountId];
    if (existing === undefined) {
      throw notFound(`Account ${accountId}`);
    }
    const next: StoredAccountMeta = {
      ...existing,
      ...(patch.label !== undefined && patch.label.trim() !== ''
        ? { label: patch.label.trim() }
        : {}),
      ...(patch.paused !== undefined ? { paused: patch.paused } : {}),
    };
    this.vendors[vendor] = {
      ...cur,
      accounts: { ...cur.accounts, [accountId]: next },
    };
    this.saveState();
    this.onAccountsChanged?.();
    this.publishPresence(teamId);
    return { ok: true };
  }

  setOrder(teamId: string, rawVendor: AccountVendor, accountIds: readonly string[]): { ok: true } {
    const vendor = requireServerHostVendor(rawVendor);
    const cur = this.vendors[vendor];
    const seen = new Set<string>();
    const nextOrder: string[] = [];
    for (const id of accountIds) {
      if (cur.accounts[id] !== undefined && !seen.has(id)) {
        seen.add(id);
        nextOrder.push(id);
      }
    }
    for (const id of cur.order) {
      if (cur.accounts[id] !== undefined && !seen.has(id)) {
        seen.add(id);
        nextOrder.push(id);
      }
    }
    this.vendors[vendor] = { ...cur, order: nextOrder };
    this.saveState();
    this.publishPresence(teamId);
    return { ok: true };
  }

  deleteAccount(teamId: string, rawVendor: AccountVendor, accountId: string): { ok: true } {
    const vendor = requireServerHostVendor(rawVendor);
    const cur = this.vendors[vendor];
    if (cur.accounts[accountId] === undefined) {
      throw notFound(`Account ${accountId}`);
    }
    const { [accountId]: _removed, ...restAccounts } = cur.accounts;
    const nextOrder = cur.order.filter((id) => id !== accountId);
    const nextActive =
      cur.activeAccountId === accountId ? (nextOrder[0] ?? null) : cur.activeAccountId;
    this.vendors[vendor] = {
      activeAccountId: nextActive,
      order: nextOrder,
      accounts: restAccounts,
    };
    rmSync(this.accountDir(vendor, accountId), { recursive: true, force: true });
    this.invalidateAccountFiles(vendor, accountId);
    this.saveState();
    this.onAccountsChanged?.();
    this.publishPresence(teamId);
    return { ok: true };
  }

  activeSignedInProviders(): ActiveServerPiProvider[] {
    const now = this.now();
    const active: ActiveServerPiProvider[] = [];
    for (const vendor of SERVER_HOST_VENDORS) {
      const cur = this.vendors[vendor];
      if (cur.activeAccountId === null) continue;
      const meta = cur.accounts[cur.activeAccountId];
      if (meta === undefined || meta.paused) continue;
      if (meta.limitedUntil !== undefined && meta.limitedUntil > now) continue;
      if (meta.cooldownUntil !== undefined && meta.cooldownUntil > now) continue;
      const catalog = SERVER_VENDOR_CATALOG[vendor];
      const paths = this.accountPaths(vendor, meta.id);
      const authFile = this.readCachedJsonRecord(paths.authPath);
      const authEntry = authFile[catalog.piProviderId];
      if (!isStoredEntryConfigured(authEntry, now)) continue;

      const modelsFile = this.readCachedJsonRecord(paths.modelsPath);
      const providersMap =
        modelsFile.providers !== null &&
        typeof modelsFile.providers === 'object' &&
        !Array.isArray(modelsFile.providers)
          ? (modelsFile.providers as Record<string, unknown>)
          : undefined;
      const rawOverride = providersMap?.[catalog.piProviderId];
      const override =
        rawOverride !== null && typeof rawOverride === 'object' && !Array.isArray(rawOverride)
          ? (rawOverride as Record<string, unknown>)
          : undefined;

      const baseUrl =
        typeof override?.baseUrl === 'string' && override.baseUrl.trim() !== ''
          ? override.baseUrl.trim()
          : catalog.baseUrl;
      const api =
        typeof override?.api === 'string' && override.api.trim() !== ''
          ? (override.api.trim() as ProviderApi)
          : catalog.api;
      const authHeader = typeof override?.authHeader === 'boolean' ? override.authHeader : true;
      const overrideModels = parseOverrideModels(override?.models);
      const models =
        overrideModels ??
        [...builtinModelIds(catalog.piProviderId)].map((id) => ({ id, name: id }));

      const credentialFingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            vendor,
            accountId: meta.id,
            authEntry,
            baseUrl,
            api,
          }),
        )
        .digest('hex')
        .slice(0, 12);

      active.push({
        vendor,
        accountId: meta.id,
        accountLabel: meta.label,
        providerId: catalog.piProviderId,
        providerLabel: catalog.label,
        baseUrl,
        api,
        authHeader,
        models,
        authEntry,
        ...(override !== undefined ? { modelsProviderOverride: override } : {}),
        credentialFingerprint,
      });
    }
    return active;
  }

  expiredActiveAccount(vendor: ServerHostVendor): string | null {
    const cur = this.vendors[vendor];
    if (cur.activeAccountId === null || cur.accounts[cur.activeAccountId] === undefined)
      return null;
    return this.isAccountConfiguredSync(vendor, cur.activeAccountId, this.now())
      ? null
      : cur.activeAccountId;
  }

  activeProviderFor(providerId: string): ActiveServerPiProvider | null {
    const vendor = serverVendorForPiProvider(providerId);
    if (vendor === null) return null;
    return this.activeSignedInProviders().find((entry) => entry.vendor === vendor) ?? null;
  }
}

const managersByDb = new WeakMap<object, ServerAccountsManager>();

export function registerServerAccountsForDb(db: object, manager: ServerAccountsManager): void {
  managersByDb.set(db, manager);
}

export function activeServerPiProviders(db: object): ActiveServerPiProvider[] {
  return managersByDb.get(db)?.activeSignedInProviders() ?? [];
}

export function expiredServerAccountFor(db: object, vendor: ServerHostVendor): string | null {
  return managersByDb.get(db)?.expiredActiveAccount(vendor) ?? null;
}

export function activeServerPiProviderFor(
  db: object,
  providerId: string,
): ActiveServerPiProvider | null {
  return managersByDb.get(db)?.activeProviderFor(providerId) ?? null;
}
