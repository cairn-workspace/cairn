import { orderByKeys } from "../../../../packages/shared/src/models/provider-order";
import type { CairnProvider } from "../api/types";

export interface ProviderOrderTarget {
  key: string;
  vendor: string | null;
  offers?: readonly { key: string }[];
}

const CANONICAL_PREFIX = /^(subscription|provider|account):[^\s]+$/;

function cleanOrderToken(value: string): string {
  return value.trim().replace(/\s+/g, "-");
}

function matchingProvidersFor(
  target: ProviderOrderTarget,
  configuredProviders: readonly CairnProvider[],
): CairnProvider[] {
  const keys = new Set([target.key, ...(target.offers?.map((o) => o.key) ?? [])]);
  return configuredProviders.filter(
    (p) => (p.providerId !== undefined && keys.has(p.providerId)) || (p.id !== undefined && keys.has(p.id)),
  );
}

export function canonicalProviderOrderKey(
  target: ProviderOrderTarget,
  configuredProviders: readonly CairnProvider[] = [],
): string {
  if (target.vendor) {
    const cleanVendor = cleanOrderToken(target.vendor);
    if (cleanVendor) return `subscription:${cleanVendor}`;
  }
  const matched = matchingProvidersFor(target, configuredProviders)[0];
  if (matched?.id) {
    const cleanId = cleanOrderToken(matched.id);
    if (cleanId) return `provider:${cleanId}`;
  }
  const trimmed = target.key.trim();
  if (CANONICAL_PREFIX.test(trimmed)) return trimmed;
  return `provider:${cleanOrderToken(target.key)}`;
}

export function providerOrderMatchKeys(
  target: ProviderOrderTarget,
  configuredProviders: readonly CairnProvider[] = [],
): string[] {
  const keys = new Set<string>();
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) keys.add(trimmed);
  };
  add(canonicalProviderOrderKey(target, configuredProviders));
  if (target.vendor) {
    const cleanVendor = cleanOrderToken(target.vendor);
    const cleanKey = cleanOrderToken(target.key);
    if (cleanVendor) {
      add(`subscription:${cleanVendor}`);
      add(`account:${cleanVendor}`);
    }
    if (cleanKey) add(`subscription:${cleanKey}`);
  }
  const cleanKey = cleanOrderToken(target.key);
  if (cleanKey) add(`provider:${cleanKey}`);
  for (const matched of matchingProvidersFor(target, configuredProviders)) {
    if (matched.id) {
      const cleanId = cleanOrderToken(matched.id);
      if (cleanId) add(`provider:${cleanId}`);
    }
    if (matched.providerId) {
      const cleanProviderId = cleanOrderToken(matched.providerId);
      if (cleanProviderId) add(`provider:${cleanProviderId}`);
    }
  }
  add(target.key);
  add(target.vendor);
  for (const offer of target.offers ?? []) {
    const cleanOffer = cleanOrderToken(offer.key);
    if (cleanOffer) add(`provider:${cleanOffer}`);
    add(offer.key);
  }
  return [...keys];
}

export function buildProviderOrderPayload(
  targets: readonly ProviderOrderTarget[],
  configuredProviders: readonly CairnProvider[] = [],
): string[] {
  const seen = new Set<string>();
  const order: string[] = [];
  for (const target of targets) {
    const key = canonicalProviderOrderKey(target, configuredProviders);
    if (!CANONICAL_PREFIX.test(key) || seen.has(key)) continue;
    seen.add(key);
    order.push(key);
  }
  return order;
}

export function sortByProviderOrder<T>(
  items: readonly T[],
  targetOf: (item: T) => ProviderOrderTarget,
  savedOrder: readonly string[] | null | undefined,
  configuredProviders: readonly CairnProvider[] = [],
): T[] {
  return orderByKeys(
    items,
    (item) => providerOrderMatchKeys(targetOf(item), configuredProviders),
    savedOrder,
  );
}
