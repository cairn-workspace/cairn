import { isFastModeServiceTier } from "../../../../../packages/shared/src/models/fast-mode";
import type { ModelCatalogItem, OptionDetail, ProviderModelGroup } from "../../api/types";
import type { ModelChoiceView } from "./state";

export function mergeCatalogItem(cur: ModelCatalogItem, item: ModelCatalogItem, fromSource: boolean): ModelCatalogItem {
  const mergedThinking = cur.thinkingLevels && cur.thinkingLevels.length > 0 ? cur.thinkingLevels : item.thinkingLevels;
  const mergedDefault = cur.thinkingDefault ?? item.thinkingDefault;
  const supportsFastMode = cur.supportsFastMode || item.supportsFastMode;
  const free = cur.free || item.free;
  const merged = {
    thinkingLevels: mergedThinking,
    thinkingDefault: mergedDefault,
    supportsFastMode,
    free,
    thinkingDetails: cur.thinkingDetails ?? item.thinkingDetails,
    serviceTierDetails: cur.serviceTierDetails ?? item.serviceTierDetails,
  };
  if (cur.runnable === false && item.runnable === true && fromSource) {
    return { ...item, ...merged };
  }
  if (
    mergedThinking !== cur.thinkingLevels ||
    mergedDefault !== cur.thinkingDefault ||
    merged.thinkingDetails !== cur.thinkingDetails ||
    merged.serviceTierDetails !== cur.serviceTierDetails ||
    supportsFastMode !== cur.supportsFastMode ||
    free !== cur.free
  ) {
    return { ...cur, ...merged };
  }
  return cur;
}

export function fastTierInCatalog(
  catalog: readonly ProviderModelGroup[],
  sel: { provider?: string | null; modelId?: string | null } | null,
): OptionDetail | null {
  for (const group of catalog) {
    const model = group.models.find(
      (one) => one.provider === sel?.provider && one.modelId === sel?.modelId && one.serviceTierDetails,
    );
    if (model) return model.serviceTierDetails?.find((tier) => isFastModeServiceTier(tier.id)) ?? null;
  }
  return null;
}

export function tierPayloadForCatalog(
  catalog: readonly ProviderModelGroup[],
  choice: ModelChoiceView,
): { serviceTier?: string | null } {
  return fastTierInCatalog(catalog, choice) ? { serviceTier: choice.serviceTier ?? null } : {};
}
