import type { WebProvider, WebSearchConfigResponse, WebSearchProviderStatus } from "../api/web-search";

export const takesPart = (engine: WebSearchProviderStatus): boolean => engine.configured && engine.enabled;

export function searchOrder(config: WebSearchConfigResponse): WebSearchProviderStatus[] {
  const wanted = [...(config.primaryProvider ? [config.primaryProvider] : []), ...config.fallbackOrder];
  return [...new Set<WebProvider>(wanted)].flatMap((id) => config.providers.filter((engine) => engine.provider === id && takesPart(engine)));
}

export function routeChoices(config: WebSearchConfigResponse): { provider: WebProvider | null; label: string }[] {
  return [{ provider: null, label: "自动" }, ...config.providers.filter(takesPart).map((engine) => ({ provider: engine.provider, label: engine.label }))];
}

export function chosenRoute(config: WebSearchConfigResponse): { provider: WebProvider | null; label: string } {
  const choices = routeChoices(config);
  return choices.find((choice) => choice.provider === config.primaryProvider) ?? choices[0]!;
}

export function routeLine(config: WebSearchConfigResponse): string {
  const [first, ...rest] = searchOrder(config).map((engine) => engine.label);
  if (!first) return "还没有配置搜索引擎，任务只能用 Agent 自带的搜索。";
  if (rest.length === 0) return `只用 ${first}，它不成功时没有别的可换。`;
  return `先用 ${first}，不成功时依次换 ${rest.join("、")}。`;
}
