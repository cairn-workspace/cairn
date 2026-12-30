import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecretBox } from '@cairn/shared';
import { isLoopbackUrl } from '@cairn/shared/loopback';
import { eq } from 'drizzle-orm';
import { resolvePiModelDefinition } from '../../accounts/providers/provider-catalog.js';
import { openProviderKey } from '../../accounts/providers/providers.js';
import type { Db } from '../../db/client.js';
import { provider } from '../../db/schema.js';
import { activeServerPiProviders } from '../../machines/server-host-accounts.js';
import {
  installCoordinatorPiTurnLockExtension,
  removeTurnLockFile,
} from './oar-pi-turn-lock-extension.js';

export type PiSerializedModel = Record<string, unknown> & {
  id: string;
  name: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  cost?: unknown;
  compat?: Record<string, unknown>;
};

export type PiAgentCredential = {
  allowedProviderIds: string[];
  providers: Record<string, unknown>;
  auth: Record<string, { type: 'api_key'; key: string }>;
  hasLoopback: boolean;
};

/**
 * DB-backed Pi provider config + decrypted API keys, gated by the allowed provider
 * ids for this session. This is the secret material a runner cannot read from its
 * own host config; the runner merges it with its local Pi agent files.
 */
export function buildPiAgentCredential(args: {
  readonly db: Db;
  readonly box: SecretBox;
  readonly teamId: string;
  readonly allowedProviderIds: ReadonlySet<string>;
}): PiAgentCredential {
  const rows = args.db.select().from(provider).where(eq(provider.teamId, args.teamId)).all();
  const providers: Record<string, unknown> = {};
  const auth: Record<string, { type: 'api_key'; key: string }> = {};
  let hasLoopback = false;
  for (const row of rows) {
    if (isLoopbackUrl(row.baseUrl)) hasLoopback = true;
    const allowed = args.allowedProviderIds.has(row.providerId);
    let apiKey: string | null = null;
    try {
      apiKey =
        openProviderKey({ db: args.db, box: args.box }, args.teamId, row.providerId)?.apiKey ??
        null;
    } catch {
      apiKey = null;
    }
    const models: PiSerializedModel[] = row.models.map(
      (m) => resolvePiModelDefinition(row, m) as PiSerializedModel,
    );
    providers[row.providerId] = {
      baseUrl: row.baseUrl,
      api: row.api,
      authHeader: row.authHeader,
      ...(Object.keys(row.compat).length > 0 ? { compat: row.compat } : {}),
      ...(apiKey && allowed ? { apiKey } : {}),
      models,
    };
    if (apiKey && allowed) {
      auth[row.providerId] = { type: 'api_key', key: apiKey };
    }
  }
  return {
    allowedProviderIds: [...args.allowedProviderIds].sort(),
    providers,
    auth,
    hasLoopback,
  };
}

function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

function mergeNoProxy(existing: string | undefined): string {
  const entries = new Set(
    (existing ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  );
  entries.add('127.0.0.1');
  entries.add('localhost');
  return [...entries].join(',');
}

function safeTeamDirSegment(teamId: string): string {
  return teamId.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * One directory per (team, allowed key set): a metered key one session was allowed
 * to use never lands in the `auth.json` another concurrent session reads, and a
 * later dispatch with a different set cannot overwrite it underneath a live run.
 */
function agentDirSegment(
  teamId: string,
  allowed: ReadonlySet<string>,
  serverFingerprints: readonly string[],
): string {
  const payload =
    serverFingerprints.length > 0
      ? { allowed: [...allowed].sort(), server: [...serverFingerprints].sort() }
      : [...allowed].sort();
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  return `${safeTeamDirSegment(teamId)}-${digest}`;
}

/**
 * Materialize Cairn DB-configured providers (and decrypted API keys), active
 * signed-in Coordinator server-host OAuth accounts (unless `includeServerAccounts`
 * is `false`), and the Coordinator turn-lock Pi extension into a private `0700`
 * Pi agent directory (`models.json`, `0600` `auth.json`, and `extensions/cairn-turn-lock.js`).
 */
interface CachedPiAgentDirSync {
  readonly fingerprint: string;
  readonly modelsMtimeMs: number;
  readonly authMtimeMs: number;
  readonly extMtimeMs: number;
  readonly env: Readonly<Record<string, string>>;
}

const piAgentDirSyncCache = new WeakMap<Db, Map<string, CachedPiAgentDirSync>>();

function fileMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function stableSyncFingerprint(
  providers: Record<string, unknown>,
  auth: Record<string, unknown>,
  noProxy: string | undefined,
): string {
  const sortedProviders = Object.fromEntries(
    Object.keys(providers)
      .sort()
      .map((k) => [k, providers[k]]),
  );
  const sortedAuth = Object.fromEntries(
    Object.keys(auth)
      .sort()
      .map((k) => [k, auth[k]]),
  );
  return createHash('sha256')
    .update(
      JSON.stringify({ providers: sortedProviders, auth: sortedAuth, noProxy: noProxy ?? null }),
    )
    .digest('hex');
}

const SAFE_PI_AGENT_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Remove a disposed Coordinator session's `<dataDir>/pi-agent/<sessionId>` directory
 * (if present), mirroring the daemon's `cleanupPiAgentDir`.
 */
export function cleanupCoordinatorPiAgentDir(dataDir: string | undefined, sessionId: string): void {
  if (!dataDir) return;
  if (!SAFE_PI_AGENT_SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) return;
  rmSync(join(dataDir, 'pi-agent', sessionId), { recursive: true, force: true });
}

/**
 * Remove per-session disk artifacts created for a disposed Coordinator session
 * (turn-lock file and any session-scoped `pi-agent/<sessionId>` directory).
 */
export function cleanupCoordinatorSessionArtifacts(
  dataDir: string | undefined,
  session: { readonly sessionId: string; readonly turnLockFile?: string },
): void {
  if (session.turnLockFile !== undefined) {
    removeTurnLockFile(session.turnLockFile);
  }
  cleanupCoordinatorPiAgentDir(dataDir, session.sessionId);
}

export function syncCoordinatorPiAgentDir(args: {
  readonly db: Db;
  readonly box?: SecretBox;
  readonly dataDir?: string;
  readonly teamId: string;
  /**
   * Provider ids whose credentials may be written. Callers pass the subscription
   * keys plus the providers the run is routed to, so a pi runtime cannot silently
   * fall over to another pay-per-token key.
   */
  readonly allowedProviderIds: ReadonlySet<string>;
  readonly includeServerAccounts?: boolean;
}): Record<string, string> {
  const rows = args.db.select().from(provider).where(eq(provider.teamId, args.teamId)).all();
  const providers: Record<string, unknown> = {};
  const auth: Record<string, unknown> = {};
  let hasLoopback = false;
  for (const row of rows) {
    if (isLoopbackUrl(row.baseUrl)) hasLoopback = true;
    const allowed = args.allowedProviderIds.has(row.providerId);
    let apiKey: string | null = null;
    if (args.box) {
      try {
        apiKey =
          openProviderKey({ db: args.db, box: args.box }, args.teamId, row.providerId)?.apiKey ??
          null;
      } catch {
        apiKey = null;
      }
    }
    const models: PiSerializedModel[] = row.models.map(
      (m) => resolvePiModelDefinition(row, m) as PiSerializedModel,
    );
    providers[row.providerId] = {
      baseUrl: row.baseUrl,
      api: row.api,
      authHeader: row.authHeader,
      ...(Object.keys(row.compat).length > 0 ? { compat: row.compat } : {}),
      ...(apiKey && allowed ? { apiKey } : {}),
      models,
    };
    if (apiKey && allowed) {
      auth[row.providerId] = { type: 'api_key', key: apiKey };
    }
  }

  const serverFingerprints: string[] = [];
  if (args.includeServerAccounts !== false) {
    for (const srv of activeServerPiProviders(args.db)) {
      if (!args.allowedProviderIds.has(srv.providerId)) continue;
      if (auth[srv.providerId] === undefined) {
        auth[srv.providerId] = srv.authEntry;
        serverFingerprints.push(`${srv.providerId}:${srv.credentialFingerprint}`);
      }
      if (srv.modelsProviderOverride !== undefined && providers[srv.providerId] === undefined) {
        providers[srv.providerId] = srv.modelsProviderOverride;
        if (isLoopbackUrl(srv.baseUrl)) hasLoopback = true;
      }
    }
  }

  const baseDir = args.dataDir ? join(args.dataDir, 'pi-agent') : join(tmpdir(), 'cairn-pi-agent');
  const teamDir = join(
    baseDir,
    agentDirSegment(args.teamId, args.allowedProviderIds, serverFingerprints),
  );
  const noProxy = hasLoopback ? mergeNoProxy(process.env.NO_PROXY) : undefined;
  const fingerprint = stableSyncFingerprint(providers, auth, noProxy);
  const modelsPath = join(teamDir, 'models.json');
  const authPath = join(teamDir, 'auth.json');
  const extPath = join(teamDir, 'extensions', 'cairn-turn-lock.js');
  let dbCache = piAgentDirSyncCache.get(args.db);
  const cached = dbCache?.get(teamDir);
  if (
    cached !== undefined &&
    cached.fingerprint === fingerprint &&
    fileMtimeMs(modelsPath) === cached.modelsMtimeMs &&
    fileMtimeMs(authPath) === cached.authMtimeMs &&
    fileMtimeMs(extPath) === cached.extMtimeMs
  ) {
    return { ...cached.env };
  }

  mkdirSync(teamDir, { recursive: true, mode: 0o700 });
  chmodSync(teamDir, 0o700);

  writePrivateJsonAtomic(modelsPath, {
    providers,
  });
  writePrivateJsonAtomic(authPath, auth);
  installCoordinatorPiTurnLockExtension(teamDir);

  const env: Record<string, string> = {
    PI_CODING_AGENT_DIR: teamDir,
    OAR_PI_AGENT_DIR: teamDir,
    ...(noProxy !== undefined ? { NO_PROXY: noProxy } : {}),
  };
  const modelsMtimeMs = fileMtimeMs(modelsPath);
  const authMtimeMs = fileMtimeMs(authPath);
  const extMtimeMs = fileMtimeMs(extPath);
  if (modelsMtimeMs !== null && authMtimeMs !== null && extMtimeMs !== null) {
    if (dbCache === undefined) {
      dbCache = new Map();
      piAgentDirSyncCache.set(args.db, dbCache);
    }
    dbCache.set(teamDir, {
      fingerprint,
      modelsMtimeMs,
      authMtimeMs,
      extMtimeMs,
      env,
    });
  }
  return { ...env };
}
