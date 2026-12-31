import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AvailableInstallation,
  createOpencodeProviderAuth,
  createPiCliProviderAuth,
  createQwenProviderAuth,
  type InventoryOptions,
  type OpencodeProviderAuth,
  type OpencodeProviderAuthOptions,
  type PiCliProviderAuth,
  type ProviderAuthStatus,
  type QwenProvider,
  type QwenProviderAuth,
  type QwenProviderAuthOptions,
  type QwenProviderConnectOptions,
  type QwenProviderConnectResult,
  type Runtime,
  type SessionOptions,
  type SkillEntry,
} from './runtimes.js';

export interface OpencodeAuthProbeResult {
  readonly kind: 'logged_in' | 'logged_out' | 'unknown';
  readonly detail?: string;
  readonly account?: {
    readonly email?: string;
    readonly displayName?: string;
    readonly plan?: string;
    readonly expiresAt?: string;
  };
}

export interface ProbeOpencodeProviderAuthOptions extends OpencodeProviderAuthOptions {
  readonly createFacade?: (
    installation: AvailableInstallation,
    options?: OpencodeProviderAuthOptions,
  ) => Promise<OpencodeProviderAuth>;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isGenericLabel(value: string | undefined): boolean {
  if (value === undefined) return true;
  const lower = value.trim().toLowerCase();
  return lower === '' || lower === 'default' || lower === 'opencode';
}

function toIsoExpiresAt(value: unknown): string | undefined {
  const num = typeof value === 'bigint' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num) || num <= 0) return undefined;
  const ms = num < 1e12 ? num * 1000 : num;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function resolveOpencodeDataDir(env: Readonly<Record<string, string | null | undefined>>): string {
  const xdg = nonEmptyString(env.XDG_DATA_HOME);
  if (xdg !== undefined) return join(xdg, 'opencode');
  const home = nonEmptyString(env.HOME) ?? homedir();
  return join(home, '.local', 'share', 'opencode');
}

function formatOpenCodePlan(
  providerId: string | undefined,
  explicitPlan: string | undefined,
  orgName: string | undefined,
  server: string | undefined,
): string | undefined {
  if (explicitPlan !== undefined) return explicitPlan;
  if (providerId === 'opencode-go') return 'OpenCode Go';
  if (providerId === 'opencode-zen') return 'OpenCode Zen';
  if (orgName !== undefined && !isGenericLabel(orgName)) return orgName;
  if (server?.includes('opencode.ai/console')) return 'OpenCode Console';
  if (providerId !== undefined && providerId !== 'opencode') return providerId;
  return undefined;
}

function extractCredentialAccount(
  providerId: string | undefined,
  rowLabel: string | undefined,
  raw: Record<string, unknown>,
): OpencodeAuthProbeResult['account'] | undefined {
  const metadata =
    raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
      ? (raw.metadata as Record<string, unknown>)
      : undefined;
  const hasSecret =
    nonEmptyString(raw.access) !== undefined ||
    nonEmptyString(raw.refresh) !== undefined ||
    nonEmptyString(raw.key) !== undefined ||
    nonEmptyString(raw.token) !== undefined ||
    nonEmptyString(raw.apiKey) !== undefined ||
    nonEmptyString(raw.type) !== undefined;
  if (!hasSecret) return undefined;

  const email = nonEmptyString(raw.email) ?? nonEmptyString(metadata?.email);
  const handle =
    nonEmptyString(raw.accountId) ??
    nonEmptyString(metadata?.accountID) ??
    nonEmptyString(metadata?.accountId) ??
    nonEmptyString(raw.username) ??
    nonEmptyString(raw.handle);
  const orgName = nonEmptyString(metadata?.orgName) ?? nonEmptyString(raw.orgName);
  const server = nonEmptyString(metadata?.server) ?? nonEmptyString(raw.server);
  const explicitPlan =
    nonEmptyString(raw.plan) ?? nonEmptyString(metadata?.plan) ?? nonEmptyString(metadata?.tier);
  const plan = formatOpenCodePlan(providerId, explicitPlan, orgName, server);
  const expiresAt = toIsoExpiresAt(raw.expires ?? raw.expiresAt);
  const cleanLabel = isGenericLabel(rowLabel) ? undefined : rowLabel;
  const cleanOrg = isGenericLabel(orgName) ? undefined : orgName;
  const displayName = email ?? cleanLabel ?? cleanOrg ?? handle ?? plan ?? providerId ?? rowLabel;

  return {
    ...(email !== undefined ? { email } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function credentialPriority(
  providerId: string | undefined,
  active: number | null,
  hasEmail: boolean,
): number {
  let score = 0;
  if (active === 1) score += 100;
  if (hasEmail) score += 50;
  if (providerId === 'opencode-go') score += 30;
  else if (providerId === 'opencode-zen') score += 25;
  else if (providerId === 'opencode') score += 20;
  return score;
}

function readOpenCodeDb(dbPath: string): OpencodeAuthProbeResult['account'] | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name?: unknown;
        }>
      )
        .map((row) => nonEmptyString(row.name))
        .filter((name): name is string => name !== undefined),
    );

    let bestCred:
      | { score: number; account: NonNullable<OpencodeAuthProbeResult['account']> }
      | undefined;
    if (tables.has('credential')) {
      const rows = db
        .prepare(
          'SELECT integration_id, label, value, active, time_updated FROM credential ORDER BY COALESCE(active, 0) DESC, time_updated DESC',
        )
        .all() as Array<{
        integration_id?: unknown;
        label?: unknown;
        value?: unknown;
        active?: unknown;
      }>;
      for (const row of rows) {
        const rawValue = nonEmptyString(row.value);
        if (rawValue === undefined) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawValue);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const providerId = nonEmptyString(row.integration_id);
        const rowLabel = nonEmptyString(row.label);
        const account = extractCredentialAccount(
          providerId,
          rowLabel,
          parsed as Record<string, unknown>,
        );
        if (account === undefined) continue;
        const activeVal =
          typeof row.active === 'number'
            ? row.active
            : typeof row.active === 'bigint'
              ? Number(row.active)
              : null;
        const score = credentialPriority(providerId, activeVal, account.email !== undefined);
        if (bestCred === undefined || score > bestCred.score) {
          bestCred = { score, account };
        }
      }
    }
    let accountRowAccount: OpencodeAuthProbeResult['account'] | undefined;
    if (tables.has('account')) {
      let activeAccountId: string | undefined;
      if (tables.has('account_state')) {
        const stateRow = db.prepare('SELECT active_account_id FROM account_state LIMIT 1').get() as
          | { active_account_id?: unknown }
          | undefined;
        activeAccountId = nonEmptyString(stateRow?.active_account_id);
      }
      const acctRows = db
        .prepare('SELECT id, email, url, token_expiry FROM account ORDER BY time_updated DESC')
        .all() as Array<{
        id?: unknown;
        email?: unknown;
        url?: unknown;
        token_expiry?: unknown;
      }>;
      const chosen =
        (activeAccountId !== undefined
          ? acctRows.find((r) => nonEmptyString(r.id) === activeAccountId)
          : undefined) ?? acctRows[0];
      if (chosen !== undefined) {
        const email = nonEmptyString(chosen.email);
        const url = nonEmptyString(chosen.url);
        const expiresAt = toIsoExpiresAt(chosen.token_expiry);
        const plan = formatOpenCodePlan('opencode', undefined, undefined, url);
        if (email !== undefined) {
          accountRowAccount = {
            email,
            displayName: email,
            ...(plan !== undefined ? { plan } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          };
        }
      }
    }

    if (bestCred !== undefined && accountRowAccount !== undefined) {
      const mergedEmail = bestCred.account.email ?? accountRowAccount.email;
      const mergedPlan = bestCred.account.plan ?? accountRowAccount.plan;
      const mergedExpiresAt = bestCred.account.expiresAt ?? accountRowAccount.expiresAt;
      const mergedDisplayName =
        mergedEmail ??
        (!isGenericLabel(bestCred.account.displayName)
          ? bestCred.account.displayName
          : accountRowAccount.displayName);
      return {
        ...(mergedEmail !== undefined ? { email: mergedEmail } : {}),
        ...(mergedDisplayName !== undefined ? { displayName: mergedDisplayName } : {}),
        ...(mergedPlan !== undefined ? { plan: mergedPlan } : {}),
        ...(mergedExpiresAt !== undefined ? { expiresAt: mergedExpiresAt } : {}),
      };
    }

    return bestCred?.account ?? accountRowAccount;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function readOpenCodeAuthJson(
  authJsonPath: string,
): OpencodeAuthProbeResult['account'] | undefined {
  if (!existsSync(authJsonPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(authJsonPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    let best:
      | { score: number; account: NonNullable<OpencodeAuthProbeResult['account']> }
      | undefined;
    for (const [providerId, rawEntry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
      const account = extractCredentialAccount(
        providerId,
        undefined,
        rawEntry as Record<string, unknown>,
      );
      if (account === undefined) continue;
      const score = credentialPriority(providerId, 1, account.email !== undefined);
      if (best === undefined || score > best.score) {
        best = { score, account };
      }
    }
    return best?.account;
  } catch {
    return undefined;
  }
}

export function readOpenCodeLocalAuthStore(
  env: Readonly<Record<string, string | null | undefined>> = process.env,
): OpencodeAuthProbeResult['account'] | undefined {
  const dir = resolveOpencodeDataDir(env);
  const fromDb = readOpenCodeDb(join(dir, 'opencode.db'));
  const fromJson = readOpenCodeAuthJson(join(dir, 'auth.json'));
  if (fromDb === undefined) return fromJson;
  if (fromJson === undefined) return fromDb;
  const email = fromDb.email ?? fromJson.email;
  const plan = fromDb.plan ?? fromJson.plan;
  const expiresAt = fromDb.expiresAt ?? fromJson.expiresAt;
  const displayName =
    email ??
    (!isGenericLabel(fromDb.displayName) ? fromDb.displayName : fromJson.displayName) ??
    fromDb.displayName;
  return {
    ...(email !== undefined ? { email } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}
function mergeOpenCodeAccounts(
  local: OpencodeAuthProbeResult['account'] | undefined,
  facadeDisplayName: string | undefined,
  facadeProviderId: string | undefined,
): NonNullable<OpencodeAuthProbeResult['account']> {
  const email = local?.email;
  const cleanFacadeLabel = isGenericLabel(facadeDisplayName) ? undefined : facadeDisplayName;
  const facadePlan =
    facadeProviderId === 'opencode-go' || facadeProviderId === 'opencode-zen'
      ? formatOpenCodePlan(facadeProviderId, undefined, undefined, undefined)
      : undefined;
  const plan = local?.plan ?? facadePlan;
  const displayName =
    email ??
    (!isGenericLabel(local?.displayName) ? local?.displayName : undefined) ??
    cleanFacadeLabel ??
    plan ??
    facadeDisplayName ??
    facadeProviderId;
  return {
    ...(email !== undefined ? { email } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(local?.expiresAt !== undefined ? { expiresAt: local.expiresAt } : {}),
  };
}

export async function probeOpencodeProviderAuth(
  installation: AvailableInstallation,
  options: ProbeOpencodeProviderAuthOptions = {},
): Promise<OpencodeAuthProbeResult> {
  const localAccount = readOpenCodeLocalAuthStore(options.env ?? process.env);
  if (
    options.createFacade === undefined &&
    localAccount !== undefined &&
    (localAccount.email !== undefined || !isGenericLabel(localAccount.displayName))
  ) {
    return { kind: 'logged_in', account: localAccount };
  }

  const { createFacade = createOpencodeProviderAuth, ...facadeOptions } = options;
  let facade: OpencodeProviderAuth | undefined;
  try {
    facade = await createFacade(installation, {
      idleMs: 0,
      loopback: 'refuse',
      ...facadeOptions,
    });
    const providers = await facade.listProviders({ resolve: false });
    const configured = providers.find((entry) => entry.configured);
    if (configured === undefined) {
      if (localAccount !== undefined) {
        return { kind: 'logged_in', account: localAccount };
      }
      return { kind: 'logged_out' };
    }
    const displayName = configured.label?.trim() || configured.providerId;
    return {
      kind: 'logged_in',
      account: mergeOpenCodeAccounts(localAccount, displayName, configured.providerId),
    };
  } catch (error) {
    if (localAccount !== undefined) {
      return { kind: 'logged_in', account: localAccount };
    }
    return {
      kind: 'unknown',
      detail:
        error instanceof Error && error.message.trim() !== ''
          ? error.message
          : 'OpenCode auth probe failed',
    };
  } finally {
    await facade?.close().catch(() => {});
  }
}

export interface ProbeQwenProviderAuthOptions extends QwenProviderAuthOptions {
  readonly createFacade?: (
    installation: Extract<AvailableInstallation, { readonly via: 'executable' }>,
    options?: QwenProviderAuthOptions,
  ) => Promise<QwenProviderAuth>;
}

export async function probeQwenProviderAuth(
  installation: AvailableInstallation,
  options: ProbeQwenProviderAuthOptions = {},
): Promise<readonly QwenProvider[]> {
  if (installation.via !== 'executable') return [];
  const { createFacade = createQwenProviderAuth, ...facadeOptions } = options;
  try {
    const facade = await createFacade(installation, facadeOptions);
    return await facade.listProviders();
  } catch {
    return [];
  }
}

export async function connectQwenProviderAuth(
  installation: AvailableInstallation,
  connectOptions: QwenProviderConnectOptions,
  options: ProbeQwenProviderAuthOptions = {},
): Promise<QwenProviderConnectResult> {
  if (installation.via !== 'executable') {
    throw new Error('Qwen provider auth requires an executable installation');
  }
  const { createFacade = createQwenProviderAuth, ...facadeOptions } = options;
  const facade = await createFacade(installation, facadeOptions);
  return await facade.connect(connectOptions);
}

export interface ProbePiCliProviderAuthOptions {
  readonly env?: SessionOptions['env'];
  readonly createFacade?: (
    installation: AvailableInstallation,
    options?: { readonly env?: SessionOptions['env'] },
  ) => PiCliProviderAuth;
}

export async function probePiCliProviderAuth(
  installation: AvailableInstallation,
  options: ProbePiCliProviderAuthOptions = {},
): Promise<readonly ProviderAuthStatus[]> {
  const { createFacade = createPiCliProviderAuth, env } = options;
  try {
    const facade = createFacade(installation, env !== undefined ? { env } : undefined);
    const providers = facade.loginProviders();
    const statuses = await Promise.all(
      providers.map((provider) => facade.status(provider.providerId).catch(() => null)),
    );
    return statuses.filter((entry): entry is ProviderAuthStatus => entry?.configured === true);
  } catch {
    return [];
  }
}

export interface RuntimeSkillProbeTarget {
  readonly runtime: Pick<Runtime, 'id' | 'skills'>;
  readonly installation: AvailableInstallation;
}

export interface DiscoveredRuntimeSkills {
  readonly names: readonly string[];
  readonly entries: readonly SkillEntry[];
}

export async function discoverRuntimeSkills(
  targets: readonly RuntimeSkillProbeTarget[],
  options: InventoryOptions = {},
): Promise<DiscoveredRuntimeSkills> {
  const byName = new Map<string, SkillEntry>();
  await Promise.all(
    targets.map(async ({ runtime, installation }) => {
      if (typeof runtime.skills !== 'function') return;
      try {
        const result = await runtime.skills(installation, options);
        if (result.kind !== 'ok') return;
        for (const entry of result.items) {
          const name = entry.name.trim();
          if (name === '' || byName.has(name)) continue;
          byName.set(name, entry);
        }
      } catch {
        return;
      }
    }),
  );
  const names = [...byName.keys()].sort((a, b) => a.localeCompare(b));
  const entries = names
    .map((name) => byName.get(name))
    .filter((entry): entry is SkillEntry => entry !== undefined);
  return { names, entries };
}
