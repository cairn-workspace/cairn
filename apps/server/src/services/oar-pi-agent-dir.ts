import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecretBox } from '@cairn/shared';
import { isLoopbackHost } from '@cairn/shared/loopback';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { provider } from '../db/schema.js';
import { installCoordinatorPiTurnLockExtension } from './oar-pi-turn-lock-extension.js';
import { openProviderKey } from './providers.js';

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
    const models = row.models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      ...(m.input !== undefined ? { input: m.input } : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
      ...(m.cost !== undefined ? { cost: m.cost } : {}),
    }));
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

function readJsonRecord(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore missing or unreadable host Pi config files.
  }
  return {};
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

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function safeTeamDirSegment(teamId: string): string {
  return teamId.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * One directory per (team, allowed key set): a metered key one session was allowed
 * to use never lands in the `auth.json` another concurrent session reads, and a
 * later dispatch with a different set cannot overwrite it underneath a live run.
 */
function agentDirSegment(teamId: string, allowed: ReadonlySet<string>): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([...allowed].sort()))
    .digest('hex')
    .slice(0, 12);
  return `${safeTeamDirSegment(teamId)}-${digest}`;
}

/**
 * Materialize Cairn DB-configured providers (and decrypted API keys) plus the
 * Coordinator turn-lock Pi extension into a private `0700` Pi agent directory
 * (`models.json`, `0600` `auth.json`, and `extensions/cairn-turn-lock.js`).
 */
export function syncCoordinatorPiAgentDir(args: {
  readonly db: Db;
  readonly box?: SecretBox;
  readonly dataDir?: string;
  readonly teamId: string;
  /**
   * Provider ids whose API keys may be written, from the host files and the DB
   * alike. Callers pass the subscription keys plus the providers the run is routed
   * to, so a pi runtime cannot silently fall over to another pay-per-token key.
   */
  readonly allowedProviderIds: ReadonlySet<string>;
}): Record<string, string> {
  const rows = args.db.select().from(provider).where(eq(provider.teamId, args.teamId)).all();

  const hostAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent');
  const hostModels = readJsonRecord(join(hostAgentDir, 'models.json'));
  const hostProviders =
    hostModels.providers !== null &&
    typeof hostModels.providers === 'object' &&
    !Array.isArray(hostModels.providers)
      ? { ...(hostModels.providers as Record<string, unknown>) }
      : {};
  const hostAuth = readJsonRecord(join(hostAgentDir, 'auth.json'));
  for (const [providerId, entry] of Object.entries(hostAuth)) {
    const isApiKey =
      entry !== null &&
      typeof entry === 'object' &&
      (entry as { type?: unknown }).type === 'api_key';
    if (isApiKey && !args.allowedProviderIds.has(providerId)) delete hostAuth[providerId];
  }
  for (const [providerId, entry] of Object.entries(hostProviders)) {
    if (
      !args.allowedProviderIds.has(providerId) &&
      entry !== null &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      'apiKey' in entry
    ) {
      const { apiKey: _hostKey, ...rest } = entry as Record<string, unknown>;
      hostProviders[providerId] = rest;
    }
  }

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
    const models = row.models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      ...(m.input !== undefined ? { input: m.input } : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
      ...(m.cost !== undefined ? { cost: m.cost } : {}),
    }));
    hostProviders[row.providerId] = {
      baseUrl: row.baseUrl,
      api: row.api,
      authHeader: row.authHeader,
      ...(Object.keys(row.compat).length > 0 ? { compat: row.compat } : {}),
      ...(apiKey && allowed ? { apiKey } : {}),
      models,
    };
    if (apiKey && allowed) {
      hostAuth[row.providerId] = { type: 'api_key', key: apiKey };
    }
  }

  const baseDir = args.dataDir ? join(args.dataDir, 'pi-agent') : join(tmpdir(), 'cairn-pi-agent');
  const teamDir = join(baseDir, agentDirSegment(args.teamId, args.allowedProviderIds));
  mkdirSync(teamDir, { recursive: true, mode: 0o700 });
  chmodSync(teamDir, 0o700);

  writePrivateJsonAtomic(join(teamDir, 'models.json'), {
    ...hostModels,
    providers: hostProviders,
  });
  writePrivateJsonAtomic(join(teamDir, 'auth.json'), hostAuth);
  installCoordinatorPiTurnLockExtension(teamDir);

  return {
    PI_CODING_AGENT_DIR: teamDir,
    OAR_PI_AGENT_DIR: teamDir,
    ...(hasLoopback ? { NO_PROXY: mergeNoProxy(process.env.NO_PROXY) } : {}),
  };
}
