import type { WebProvider, WebSearchConfigResponse, WebSearchProviderStatus } from "../api/web-search";
import { t } from "../i18n";

export const takesPart = (engine: WebSearchProviderStatus): boolean => engine.configured && engine.enabled;

export function searchOrder(config: WebSearchConfigResponse): WebSearchProviderStatus[] {
  const wanted = [...(config.primaryProvider ? [config.primaryProvider] : []), ...config.fallbackOrder];
  return [...new Set<WebProvider>(wanted)].flatMap((id) => config.providers.filter((engine) => engine.provider === id && takesPart(engine)));
}

export function routeChoices(config: WebSearchConfigResponse): { provider: WebProvider | null; label: string }[] {
  return [{ provider: null, label: t("webSearch.auto") }, ...config.providers.filter(takesPart).map((engine) => ({ provider: engine.provider, label: engine.label }))];
}

export function chosenRoute(config: WebSearchConfigResponse): { provider: WebProvider | null; label: string } {
  const choices = routeChoices(config);
  return choices.find((choice) => choice.provider === config.primaryProvider) ?? choices[0]!;
}

export function routeLine(config: WebSearchConfigResponse): string {
  const [first, ...rest] = searchOrder(config).map((engine) => engine.label);
  if (!first) return t("webSearch.none");
  if (rest.length === 0) return t("webSearch.single", { first });
  return t("webSearch.fallback", { first, rest: rest.join(t("webSearch.fallbackSep")) });
}
