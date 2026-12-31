import type {
  ContextBreakdownCategory,
  ContextBreakdownItem,
  ContextBreakdownResponse,
  ContextCategoryKind,
  ContextTurnInjection,
} from "../../../../packages/shared/src/protocol/context-breakdown";
import type { I18nKey } from "../i18n/zh-CN";
import { t as defaultT } from "../i18n";

export interface ContextBarSegment {
  readonly key: string;
  readonly swatchClass: string;
  readonly pct: number;
}

export type ContextDisclosureGroup =
  | {
      readonly id: "turn_injections";
      readonly label: string;
      readonly count: number;
      readonly kind: "turns";
      readonly turns: readonly ContextTurnInjection[];
    }
  | {
      readonly id: "session_injections";
      readonly label: string;
      readonly count: number;
      readonly kind: "items";
      readonly items: readonly ContextBreakdownItem[];
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly count: number;
      readonly kind: "items";
      readonly items: readonly ContextBreakdownItem[];
    };

export interface PartitionedContextBreakdown {
  readonly barSegments: readonly ContextBarSegment[];
  readonly primaryRows: readonly ContextBreakdownCategory[];
  readonly deferredRows: readonly ContextBreakdownCategory[];
  readonly disclosureGroups: readonly ContextDisclosureGroup[];
}

function formatWithCommas(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/**
 * Formats token counts matching the reference layout:
 * - `zh-*`: `>= 10_000` uses the localized 10k unit key (`ui.context.tokensWan`), `< 10_000` with commas.
 * - other: `>= 1_000_000` in `M`, `>= 10_000` in `K`, `< 10_000` with commas.
 */
export function formatContextTokens(
  n: number,
  locale = "zh-CN",
  tr: (k: I18nKey, params?: Record<string, string | number>) => string = defaultT,
): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (locale.toLowerCase().startsWith("zh")) {
    if (n >= 10_000) {
      const wan = n / 10_000;
      const formatted = wan >= 100 ? String(Math.round(wan)) : wan.toFixed(1).replace(/\.0$/, "");
      return tr("ui.context.tokensWan", { value: formatted });
    }
    return formatWithCommas(n);
  }
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 10_000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  return formatWithCommas(n);
}

export function formatContextPct(tokens: number, contextWindow: number): string {
  if (!Number.isFinite(tokens) || !Number.isFinite(contextWindow) || contextWindow <= 0 || tokens <= 0) {
    return "0%";
  }
  const pct = (tokens / contextWindow) * 100;
  if (pct >= 10) return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
  if (pct >= 0.1) return `${pct.toFixed(1)}%`;
  return "<0.1%";
}

/**
 * Returns only `apps/nsh/tokens.json` Tailwind background classes (zero raw hex).
 */
export function categorySwatchClass(key: string, kind: ContextCategoryKind): string {
  switch (key) {
    case "messages":
      return "bg-brand-mcp";
    case "mcp_tools":
      return "bg-brand-claude";
    case "system_tools":
      return "bg-brand-openai";
    case "delta_since_update":
      return "bg-brand-stripe";
    case "system_prompt":
    case "skills":
    case "mcp_instructions":
    case "custom_agents":
    case "memory_files":
      return "bg-heat-3";
    case "autocompact_buffer":
    case "mcp_tools_deferred":
    case "system_tools_deferred":
      return "bg-heat-2";
    case "free_space":
      return "bg-heat-1";
    default:
      if (kind === "free") return "bg-heat-1";
      if (kind === "reserved" || kind === "deferred") return "bg-heat-2";
      return "bg-heat-3";
  }
}

const CATEGORY_I18N_KEYS: Readonly<Record<string, I18nKey>> = {
  messages: "ui.context.cat.messages",
  mcp_tools: "ui.context.cat.mcpTools",
  system_tools: "ui.context.cat.systemTools",
  system_prompt: "ui.context.cat.systemPrompt",
  skills: "ui.context.cat.skills",
  mcp_instructions: "ui.context.cat.mcpInstructions",
  custom_agents: "ui.context.cat.customAgents",
  memory_files: "ui.context.cat.memoryFiles",
  delta_since_update: "ui.context.cat.deltaSinceUpdate",
  autocompact_buffer: "ui.context.cat.autocompactBuffer",
  free_space: "ui.context.cat.freeSpace",
  mcp_tools_deferred: "ui.context.cat.mcpToolsDeferred",
  system_tools_deferred: "ui.context.cat.systemToolsDeferred",
};

export function localizeCategoryName(
  key: string,
  fallbackName: string,
  tr: (k: I18nKey) => string,
): string {
  const mapped = CATEGORY_I18N_KEYS[key];
  return mapped ? tr(mapped) : fallbackName;
}

const PART_KIND_I18N_KEYS: Readonly<Record<string, I18nKey>> = {
  user_input: "ui.context.part.userInput",
  handoff_state: "ui.context.part.handoffState",
  handoff_summary: "ui.context.part.handoffSummary",
  handoff_turns: "ui.context.part.handoffTurns",
  shadow_delta: "ui.context.part.shadowDelta",
  tools_changed: "ui.context.part.toolsChanged",
  memory_tail: "ui.context.part.memoryTail",
  subdir_agents: "ui.context.part.subdirAgents",
  worker_decisions: "ui.context.part.workerDecisions",
  reanchor: "ui.context.part.reanchor",
  system_wrapper: "ui.context.part.systemWrapper",
  injected_context: "ui.context.part.injectedContext",
};

export function localizeInjectionPartLabel(
  kind: string,
  fallbackLabel: string,
  tr: (k: I18nKey) => string,
): string {
  const mapped = PART_KIND_I18N_KEYS[kind];
  return mapped ? tr(mapped) : fallbackLabel;
}

export function partitionBreakdown(
  breakdown: ContextBreakdownResponse,
  tr: (k: I18nKey) => string,
): PartitionedContextBreakdown {
  const windowSize = breakdown.contextWindow > 0 ? breakdown.contextWindow : 0;
  const barSegments: ContextBarSegment[] = [];
  const primaryRows: ContextBreakdownCategory[] = [];
  const deferredRows: ContextBreakdownCategory[] = [];
  const disclosureGroups: ContextDisclosureGroup[] = [];

  if (breakdown.turnInjections.length > 0) {
    disclosureGroups.push({
      id: "turn_injections",
      label: tr("ui.context.turnInjections"),
      count: breakdown.turnInjections.length,
      kind: "turns",
      turns: breakdown.turnInjections,
    });
  }
  if (breakdown.sessionInjections.length > 0) {
    disclosureGroups.push({
      id: "session_injections",
      label: tr("ui.context.sessionInjections"),
      count: breakdown.sessionInjections.length,
      kind: "items",
      items: breakdown.sessionInjections,
    });
  }

  let usedPctSum = 0;
  for (const cat of breakdown.categories) {
    if (cat.kind === "deferred") {
      deferredRows.push(cat);
    } else {
      primaryRows.push(cat);
      if (cat.kind === "used" && windowSize > 0 && cat.tokens > 0) {
        const rawPct = (cat.tokens / windowSize) * 100;
        const clamped = Math.max(0, Math.min(rawPct, Math.max(0, 100 - usedPctSum)));
        if (clamped > 0) {
          usedPctSum += clamped;
          barSegments.push({
            key: cat.key,
            swatchClass: categorySwatchClass(cat.key, cat.kind),
            pct: clamped,
          });
        }
      }
    }
    if (cat.items && cat.items.length > 0) {
      disclosureGroups.push({
        id: `cat-${cat.key}`,
        label: localizeCategoryName(cat.key, cat.name, tr),
        count: cat.items.length,
        kind: "items",
        items: cat.items,
      });
    }
  }

  return { barSegments, primaryRows, deferredRows, disclosureGroups };
}
