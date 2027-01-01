import {
  type BatchImportApiKeyItem,
  type BatchImportApiKeysResponse,
  PROVIDER_PRESET_LABELS,
  parseApiKeyBatchText,
  resolveBatchVendorMeta,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { provider } from '../../db/schema.js';
import { probeProviderModels } from './provider-probe-models.js';

import { createProvider, type ProviderDeps } from './provider-store.js';

export type ProbeProviderModelsDeps = Parameters<typeof probeProviderModels>[0];

export type BatchImportKeyVerifier = (input: {
  vendor: string;
  apiKey: string;
  baseUrl: string;
  api: 'anthropic-messages' | 'openai-completions' | 'openai-responses';
  authHeader: boolean;
}) => Promise<{ ok: boolean; reason?: string }>;

export interface BatchImportInput {
  teamId: string;
  createdBy: string;
  rawText: string;
  validate?: boolean;
  verifyKey?: BatchImportKeyVerifier;
  probeDeps?: ProbeProviderModelsDeps;
}

function allocateProviderId(vendor: string, usedIds: Set<string>): string {
  if (!usedIds.has(vendor)) {
    usedIds.add(vendor);
    return vendor;
  }
  let suffix = 2;
  while (usedIds.has(`${vendor}-${suffix}`)) {
    suffix += 1;
  }
  const next = `${vendor}-${suffix}`;
  usedIds.add(next);
  return next;
}

function defaultVerifier(probeDeps?: ProbeProviderModelsDeps): BatchImportKeyVerifier {
  return async ({ vendor, baseUrl, api, authHeader, apiKey }) => {
    if (!probeDeps) return { ok: true };
    const result = await probeProviderModels(probeDeps, {
      providerId: vendor,
      baseUrl,
      api,
      authHeader,
      apiKey,
    });
    if (result.status === 'ok' || result.status === 'fallback') return { ok: true };
    return { ok: false, reason: result.detail ?? result.failure ?? 'API key validation failed' };
  };
}

export async function batchImportApiKeys(
  deps: ProviderDeps,
  input: BatchImportInput,
): Promise<BatchImportApiKeysResponse> {
  const parsed = parseApiKeyBatchText(input.rawText);
  const existingRows = deps.db
    .select()
    .from(provider)
    .where(eq(provider.teamId, input.teamId))
    .all();

  const usedIds = new Set<string>();
  const existingSecrets = new Set<string>();
  for (const row of existingRows) {
    usedIds.add(row.providerId);
    if (!row.apiKeyCipher) continue;
    try {
      const opened = deps.box.open(row.apiKeyCipher).trim();
      if (opened) {
        existingSecrets.add(`${row.baseUrl}\0${opened}`);
        existingSecrets.add(opened);
      }
    } catch {}
  }

  const seenInBatch = new Set<string>();
  const shouldValidate = input.validate !== false;
  const verifier = input.verifyKey ?? defaultVerifier(input.probeDeps);

  const items: BatchImportApiKeyItem[] = [];
  let added = 0;
  let duplicate = 0;
  let invalid = 0;

  for (const entry of parsed) {
    if (entry.invalidReason || !entry.vendor) {
      invalid += 1;
      items.push({
        line: entry.line,
        envKey: entry.envKey,
        maskedKey: entry.maskedKey,
        vendor: entry.vendor,
        label: entry.label,
        status: 'invalid',
        providerId: null,
        reason: entry.invalidReason ?? 'unknown-vendor',
      });
      continue;
    }

    const meta = resolveBatchVendorMeta(entry.vendor);
    if (!meta) {
      invalid += 1;
      items.push({
        line: entry.line,
        envKey: entry.envKey,
        maskedKey: entry.maskedKey,
        vendor: entry.vendor,
        label: entry.label,
        status: 'invalid',
        providerId: null,
        reason: 'unknown-vendor',
      });
      continue;
    }

    const batchKey = `${entry.vendor}\0${entry.apiKey}`;
    if (seenInBatch.has(batchKey)) {
      duplicate += 1;
      items.push({
        line: entry.line,
        envKey: entry.envKey,
        maskedKey: entry.maskedKey,
        vendor: entry.vendor,
        label: entry.label,
        status: 'duplicate',
        providerId: null,
        reason: 'duplicate-in-batch',
      });
      continue;
    }
    seenInBatch.add(batchKey);

    if (
      existingSecrets.has(`${meta.baseUrl}\0${entry.apiKey}`) ||
      existingSecrets.has(entry.apiKey)
    ) {
      duplicate += 1;
      items.push({
        line: entry.line,
        envKey: entry.envKey,
        maskedKey: entry.maskedKey,
        vendor: entry.vendor,
        label: entry.label,
        status: 'duplicate',
        providerId: null,
        reason: 'already-exists',
      });
      continue;
    }

    if (shouldValidate) {
      const check = await verifier({
        vendor: entry.vendor,
        apiKey: entry.apiKey,
        baseUrl: meta.baseUrl,
        api: meta.api,
        authHeader: meta.authHeader,
      });
      if (!check.ok) {
        invalid += 1;
        items.push({
          line: entry.line,
          envKey: entry.envKey,
          maskedKey: entry.maskedKey,
          vendor: entry.vendor,
          label: entry.label,
          status: 'invalid',
          providerId: null,
          reason: check.reason ?? 'validation-failed',
        });
        continue;
      }
    }

    const providerId = allocateProviderId(entry.vendor, usedIds);
    const label = (PROVIDER_PRESET_LABELS as Record<string, string>)[entry.vendor] ?? entry.vendor;
    createProvider(deps, {
      teamId: input.teamId,
      createdBy: input.createdBy,
      body: {
        providerId,
        label,
        baseUrl: meta.baseUrl,
        api: meta.api,
        authHeader: meta.authHeader,
        apiKey: entry.apiKey,
        models: meta.models ? [...meta.models] : [],
      },
    });
    existingSecrets.add(`${meta.baseUrl}\0${entry.apiKey}`);
    existingSecrets.add(entry.apiKey);
    added += 1;
    items.push({
      line: entry.line,
      envKey: entry.envKey,
      maskedKey: entry.maskedKey,
      vendor: entry.vendor,
      label,
      status: 'added',
      providerId,
      reason: null,
    });
  }

  return { items, summary: { added, duplicate, invalid } };
}
