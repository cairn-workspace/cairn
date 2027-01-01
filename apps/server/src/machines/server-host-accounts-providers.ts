import { createHash } from 'node:crypto';
import { type ProviderApi, storesQuotaHoldsForVendor } from '@cairn/shared';
import { builtinModelIds } from '../accounts/providers/provider-catalog.js';
import { isStoredEntryConfigured, parseOverrideModels } from './server-host-accounts-store.js';
import {
  type ActiveServerPiProvider,
  SERVER_HOST_VENDORS,
  SERVER_VENDOR_CATALOG,
  type ServerHostVendor,
  type StoredVendorState,
} from './server-host-accounts-types.js';

export function resolveActiveServerPiProviders(args: {
  readonly vendors: Record<ServerHostVendor, StoredVendorState>;
  readonly now: number;
  readonly accountPaths: (
    vendor: ServerHostVendor,
    accountId: string,
  ) => { authPath: string; modelsPath: string };
  readonly readCachedJsonRecord: (filePath: string) => Record<string, unknown>;
}): ActiveServerPiProvider[] {
  const { vendors, now, accountPaths, readCachedJsonRecord } = args;
  const active: ActiveServerPiProvider[] = [];
  for (const vendor of SERVER_HOST_VENDORS) {
    const cur = vendors[vendor];
    if (cur.activeAccountId === null) continue;
    const meta = cur.accounts[cur.activeAccountId];
    if (meta === undefined || meta.paused) continue;
    if (storesQuotaHoldsForVendor(vendor)) {
      if (meta.limitedUntil !== undefined && meta.limitedUntil > now) continue;
      if (meta.cooldownUntil !== undefined && meta.cooldownUntil > now) continue;
    }
    const catalog = SERVER_VENDOR_CATALOG[vendor];
    const paths = accountPaths(vendor, meta.id);
    const authFile = readCachedJsonRecord(paths.authPath);
    const authEntry = authFile[catalog.piProviderId];
    if (!isStoredEntryConfigured(authEntry, now)) continue;

    const modelsFile = readCachedJsonRecord(paths.modelsPath);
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
      overrideModels ?? [...builtinModelIds(catalog.piProviderId)].map((id) => ({ id, name: id }));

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
