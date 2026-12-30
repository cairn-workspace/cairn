interface OarModelOptionDetail {
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string;
}

import { type ModelOptionDetail, normalizeThinkingLevels } from '@cairn/shared';

function normalizeOptionEntry(id: string, entry: OarModelOptionDetail): ModelOptionDetail {
  const label = entry.displayName?.trim().slice(0, 128);
  const description = entry.description?.trim().slice(0, 512);
  return {
    id,
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
  };
}

export function mapThinkingDetails(
  effortDetails: readonly OarModelOptionDetail[] | undefined,
): ModelOptionDetail[] | undefined {
  if (effortDetails === undefined || effortDetails.length === 0) return undefined;
  const out: ModelOptionDetail[] = [];
  const seen = new Set<string>();
  for (const entry of effortDetails) {
    if (out.length >= 12) break;
    const mapped = normalizeThinkingLevels([entry.id])[0];
    if (mapped === undefined || seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(normalizeOptionEntry(mapped, entry));
  }
  return out.length > 0 ? out : undefined;
}

export function mapServiceTierDetails(
  details: readonly OarModelOptionDetail[] | undefined,
  serviceTiers: readonly string[] | undefined,
): ModelOptionDetail[] | undefined {
  if (details === undefined || details.length === 0) return undefined;
  const byId = new Map<string, OarModelOptionDetail>();
  for (const entry of details) {
    const id = entry.id.trim().slice(0, 64);
    if (!id || byId.has(id)) continue;
    byId.set(id, entry);
  }
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  if (serviceTiers !== undefined) {
    for (const raw of serviceTiers) {
      const id = raw.trim().slice(0, 64);
      if (!id || seen.has(id) || !byId.has(id)) continue;
      seen.add(id);
      orderedIds.push(id);
    }
  }
  for (const id of byId.keys()) {
    if (seen.has(id)) continue;
    seen.add(id);
    orderedIds.push(id);
  }
  const out = orderedIds
    .slice(0, 12)
    .map((id) => normalizeOptionEntry(id, byId.get(id) as OarModelOptionDetail));
  return out.length > 0 ? out : undefined;
}
