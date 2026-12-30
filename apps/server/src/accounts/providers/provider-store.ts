import {
  defaultAuthHeaderForProvider,
  isDeprecatedPresetModel,
  isPresetAnthropicAuthHeaderMismatch,
  maskProviderApiKey,
  type ProviderCompat,
  type ProviderModel,
  type ProviderRecord,
  type SecretBox,
  sanitizeAccountName,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { provider } from '../../db/schema.js';
import { conflict } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  providerConfigurationFingerprint,
  publicProviderCompat,
  replaceProviderCredential,
} from './provider-configuration.js';
import { providerHealth } from './provider-health.js';

export interface ProviderDeps {
  db: Db;
  box: SecretBox;
}

export type ProviderRow = typeof provider.$inferSelect;

export interface ProviderBody {
  providerId: string;
  label: string;
  accountName?: string | null;
  baseUrl: string;
  api: ProviderRecord['api'];
  authHeader?: boolean;
  compat?: ProviderCompat;
  models?: {
    id: string;
    name: string;
    contextWindow?: number;
    maxTokens?: number;
    input?: ProviderModel['input'];
    cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  }[];
  apiKey?: string | null;
}

function resolveApiKeyMask(row: ProviderRow, box?: SecretBox): string | null {
  if (row.apiKeyCipher === null) return null;
  if (!box) return '••••••••';
  try {
    return maskProviderApiKey(box.open(row.apiKeyCipher)) ?? '••••••••';
  } catch {
    return '••••••••';
  }
}

export function normalizeProviderAuthHeader(row: ProviderRow): boolean {
  return isPresetAnthropicAuthHeaderMismatch(row) ? false : row.authHeader;
}

export function toProviderRecord(row: ProviderRow, box?: SecretBox): ProviderRecord {
  const authHeader = normalizeProviderAuthHeader(row);
  const normalizedRow = authHeader === row.authHeader ? row : { ...row, authHeader };
  return {
    kind: 'custom',
    providerId: row.providerId,
    label: row.label,
    accountName: row.accountName ?? null,
    baseUrl: row.baseUrl,
    api: row.api,
    authHeader,
    apiKeyMask: resolveApiKeyMask(row, box),
    compat: publicProviderCompat(row.compat),
    configurationFingerprint: providerConfigurationFingerprint(normalizedRow),
    models: row.models.filter((m) => !isDeprecatedPresetModel(row.providerId, m.id)),
    id: row.id,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getProviderRow(
  deps: ProviderDeps,
  teamId: string,
  id: string,
): ProviderRow | undefined {
  return deps.db
    .select()
    .from(provider)
    .where(and(eq(provider.id, id), eq(provider.teamId, teamId)))
    .get();
}

export function assertProviderIdFree(
  deps: ProviderDeps,
  teamId: string,
  providerId: string,
  exceptId?: string,
): void {
  const dup = deps.db
    .select({ id: provider.id })
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
    .all()
    .find((r) => r.id !== exceptId);
  if (dup) throw conflict(`provider ${providerId} already exists`);
}

export function normalizeProviderModels(
  models: NonNullable<ProviderBody['models']>,
): ProviderModel[] {
  return models.map((m) => ({
    id: m.id,
    name: m.name,
    ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
    ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
    ...(m.input !== undefined ? { input: m.input } : {}),
    ...(m.cost !== undefined
      ? {
          cost: {
            input: m.cost.input,
            output: m.cost.output,
            cacheRead: m.cost.cacheRead ?? 0,
            cacheWrite: m.cost.cacheWrite ?? 0,
          },
        }
      : {}),
  }));
}

export function createProvider(
  deps: ProviderDeps,
  input: { teamId: string; body: ProviderBody; createdBy: string },
): ProviderRecord {
  const { body } = input;
  assertProviderIdFree(deps, input.teamId, body.providerId);
  const now = nowMs();
  const id = newRecordId();
  deps.db
    .insert(provider)
    .values({
      id,
      teamId: input.teamId,
      kind: 'custom',
      providerId: body.providerId,
      label: body.label,
      accountName: sanitizeAccountName(body.accountName),
      baseUrl: body.baseUrl,
      api: body.api,
      authHeader: body.authHeader ?? defaultAuthHeaderForProvider(body.providerId, body.api),
      ...replaceProviderCredential(
        body.compat ?? { supportsDeveloperRole: false },
        body.apiKey ? deps.box.seal(body.apiKey) : null,
      ),
      models: normalizeProviderModels(body.models ?? []),
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const row = getProviderRow(deps, input.teamId, id);
  if (!row) throw new Error('provider missing after insert');
  providerHealth.recordSuccess(`${input.teamId}/${row.providerId}`);
  return toProviderRecord(row, deps.box);
}

export function openProviderKey(
  deps: ProviderDeps,
  teamId: string,
  providerId: string,
): { row: ProviderRow; apiKey: string | null } | null {
  const row = deps.db
    .select()
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
    .get();
  if (!row) return null;
  const authHeader = normalizeProviderAuthHeader(row);
  if (authHeader !== row.authHeader) {
    deps.db.update(provider).set({ authHeader }).where(eq(provider.id, row.id)).run();
  }
  return {
    row: { ...row, authHeader, compat: publicProviderCompat(row.compat) },
    apiKey: row.apiKeyCipher === null ? null : deps.box.open(row.apiKeyCipher),
  };
}
