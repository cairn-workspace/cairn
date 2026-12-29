import type { DailyUsageDay, DailyUsageModel, DailyUsageProject } from "../api/types";
import { t } from "../i18n";
import { providerName } from "./format";

export const USAGE_WEEKS = 53;
export const USAGE_FETCH_DAYS = 371;

export type UsageRange = "30d" | "90d" | "year";

export interface UsageCell {
  date: string;
  weekday: number;
  future: boolean;
  day: DailyUsageDay | null;
  total: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface UsageGrid {
  from: string;
  days: number;
  weeks: UsageCell[][];
  monthStarts: (number | null)[];
}

export interface UsageModelRank {
  key: string;
  name: string;
  provider: string;
  tokens: number;
}

export interface UsageProviderRank {
  provider: string;
  label: string;
  tokens: number;
}

export interface UsageProjectRank {
  id: string;
  name: string;
  tokens: number;
}

export interface UsageSummary {
  usedDays: number;
  total: number;
  coordinator: number;
  tasks: number;
  outside: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheHit: number | null;
  tasksRun: number;
  cost: number | null;
  pricedDays: number;
  costCoverage: "none" | "partial" | "full";
  currentStreak: number;
  longestStreak: number;
  models: UsageModelRank[];
  providers: UsageProviderRank[];
  projects: UsageProjectRank[];
  machines: { id: string; tokens: number }[];
  tools: { id: string; tokens: number }[];
  thinking: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export function outsideToolLabel(tool: string): string {
  const known: Record<string, string> = {
    claude: "Claude Code",
    codex: "Codex",
    opencode: "OpenCode",
    antigravity: "Antigravity",
    "antigravity-acp": "Antigravity (ACP)",
    devin: "Devin",
    codebuddy: "CodeBuddy",
    grok: "Grok",
    pi: "Pi",
  };
  return known[tool] ?? (tool ? tool.charAt(0).toUpperCase() + tool.slice(1) : tool);
}

export function localDay(ms: number = Date.now(), tz?: string): string {
  try {
    const resolved = tz ?? new Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
    return new Intl.DateTimeFormat("en-CA", { timeZone: resolved }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function dateParts(date: string): [number, number, number] {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  return [y, m, d];
}

export function shiftDay(date: string, by: number): string {
  const [y, m, d] = dateParts(date);
  return new Date(Date.UTC(y, m - 1, d + by)).toISOString().slice(0, 10);
}

export function mondayIndex(date: string): number {
  const [y, m, d] = dateParts(date);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

export function dayTotal(day: DailyUsageDay): number {
  return (day.coordinator ?? 0) + (day.tasks ?? 0) + (day.outside ?? 0);
}

function levelsFor(totals: number[]): (total: number) => UsageCell["level"] {
  const used = totals.filter((t) => t > 0).sort((a, b) => a - b);
  if (used.length === 0) return () => 0;
  const cut = (p: number) => used[Math.floor(p * (used.length - 1))] ?? 0;
  const [low, mid, high] = [cut(0.25), cut(0.5), cut(0.75)];
  return (total) => {
    if (total <= 0) return 0;
    if (total <= low) return 1;
    if (total <= mid) return 2;
    if (total <= high) return 3;
    return 4;
  };
}

export function usageGrid(
  days: readonly DailyUsageDay[],
  today: string,
  shownWeeks: number = USAGE_WEEKS,
): UsageGrid {
  const windowDays = (shownWeeks - 1) * 7 + mondayIndex(today) + 1;
  const from = shiftDay(today, -(windowDays - 1));
  const shown = days.filter((d) => d.date >= from && d.date <= today);
  const byDate = new Map(shown.map((d) => [d.date, d]));
  const level = levelsFor(shown.map(dayTotal));
  const weeks: UsageCell[][] = [];
  const monthStarts: (number | null)[] = [];
  let lastMonth = -1;

  for (let w = 0; w < shownWeeks; w++) {
    const week: UsageCell[] = [];
    for (let d = 0; d < 7; d++) {
      const date = shiftDay(from, w * 7 + d);
      const day = byDate.get(date) ?? null;
      const total = day === null ? 0 : dayTotal(day);
      week.push({ date, weekday: d, future: date > today, day, total, level: level(total) });
    }
    const [, month, dom] = dateParts(shiftDay(from, w * 7));
    const shows = month !== lastMonth && (w > 0 || dom <= 7);
    monthStarts.push(shows ? month : null);
    lastMonth = month;
    weeks.push(week);
  }

  return { from, days: windowDays, weeks, monthStarts };
}

export interface UsageBar {
  date: string;
  coordinator: number;
  tasks: number;
  outside: number;
  total: number;
}

export function usageBars(days: readonly DailyUsageDay[], today: string, span: number): UsageBar[] {
  const byDate = new Map(days.map((d) => [d.date, d]));
  return Array.from({ length: span }, (_, i) => {
    const date = shiftDay(today, i - span + 1);
    const day = byDate.get(date);
    const [coordinator, tasks, outside] = [day?.coordinator ?? 0, day?.tasks ?? 0, day?.outside ?? 0];
    return { date, coordinator, tasks, outside, total: coordinator + tasks + outside };
  });
}

export function filterDaysByRange(
  days: readonly DailyUsageDay[],
  today: string,
  range: UsageRange,
): DailyUsageDay[] {
  const span = range === "30d" ? 29 : range === "90d" ? 89 : USAGE_FETCH_DAYS - 1;
  const from = shiftDay(today, -span);
  return days.filter((d) => d.date >= from && d.date <= today);
}

function inferProviderFromModelKey(key: string): string {
  const clean = key.trim();
  const colonIdx = clean.indexOf(":");
  if (colonIdx > 0) return clean.slice(0, colonIdx).toLowerCase();
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) return clean.slice(0, slashIdx).toLowerCase();
  const lower = clean.toLowerCase();
  if (lower.includes("claude")) return "anthropic";
  if (lower.includes("gemini")) return "google";
  if (lower.includes("gpt") || lower.includes("codex") || lower.startsWith("o1") || lower.startsWith("o3")) return "openai";
  if (lower.includes("deepseek")) return "deepseek";
  if (lower.includes("kimi") || lower.includes("moonshot")) return "moonshot";
  if (lower.includes("qwen")) return "qwen";
  return "other";
}

function computeStreaks(days: readonly DailyUsageDay[], today?: string): { current: number; longest: number } {
  const activeDates = new Set(days.filter((d) => dayTotal(d) > 0).map((d) => d.date));
  if (activeDates.size === 0) return { current: 0, longest: 0 };

  const sorted = [...activeDates].sort();
  let longest = 1;
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    if (shiftDay(sorted[i - 1], 1) === sorted[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  let current = 0;
  if (today) {
    let cursor = activeDates.has(today) ? today : shiftDay(today, -1);
    while (activeDates.has(cursor)) {
      current += 1;
      cursor = shiftDay(cursor, -1);
    }
  }

  return { current, longest };
}

function modelDisplayName(key: string, name?: string): string {
  const bare = key.slice(Math.max(key.lastIndexOf("/"), key.lastIndexOf(":")) + 1);
  if (name && name !== bare) return name;
  const words = bare.replace(/(\d)-(?=\d(?:-|$))/g, "$1.").split("-");
  return words.map((w) => (/^gpt$/i.test(w) ? "GPT" : w.charAt(0).toUpperCase() + w.slice(1))).join(" ").replace(/^GPT /, "GPT-");
}

export function usageSummary(
  days: readonly DailyUsageDay[],
  meta?: {
    models?: readonly DailyUsageModel[];
    projects?: readonly DailyUsageProject[];
    today?: string;
  },
): UsageSummary {
  const sum = (pick: (d: DailyUsageDay) => number) =>
    days.reduce((acc, d) => acc + pick(d), 0);

  const coordinator = sum((d) => d.coordinator ?? 0);
  const tasks = sum((d) => d.tasks ?? 0);
  const outside = sum((d) => d.outside ?? 0);
  const input = sum((d) => d.input ?? 0);
  const output = sum((d) => d.output ?? 0);
  const cacheRead = sum((d) => d.cacheRead ?? 0);
  const cacheWrite = sum((d) => d.cacheWrite ?? 0);
  const cacheDenom = input + cacheRead + cacheWrite;
  const cacheHit = cacheDenom > 0 ? cacheRead / cacheDenom : null;

  const modelMeta = new Map((meta?.models ?? []).map((m) => [m.key, m]));
  const projectMeta = new Map((meta?.projects ?? []).map((p) => [p.id, p.name]));

  const modelSums = new Map<string, number>();
  const rawProjectSums = new Map<string, number>();
  const machineSums = new Map<string, number>();
  const toolSums = new Map<string, number>();
  const todoSet = new Set<string>();

  for (const d of days) {
    for (const [k, v] of Object.entries(d.models ?? {})) {
      if (v > 0) modelSums.set(k, (modelSums.get(k) ?? 0) + v);
    }
    for (const [pid, v] of Object.entries(d.projects ?? {})) {
      if (v > 0) rawProjectSums.set(pid, (rawProjectSums.get(pid) ?? 0) + v);
    }
    for (const [id, v] of Object.entries(d.machines ?? {})) {
      machineSums.set(id, (machineSums.get(id) ?? 0) + v);
    }
    for (const [tool, v] of Object.entries(d.tools ?? {})) {
      if (v > 0) toolSums.set(tool, (toolSums.get(tool) ?? 0) + v);
    }
    for (const tid of d.todos ?? []) {
      if (tid) todoSet.add(tid);
    }
  }

  const projectSums = new Map<string, { name: string; tokens: number }>();
  for (const [pid, tokens] of rawProjectSums.entries()) {
    const known = projectMeta.get(pid);
    const isOpaqueId = !known && /^[A-Za-z0-9_-]{16,}$/.test(pid);
    const key = isOpaqueId ? "__archived__" : pid;
    const name = pid === "folder:" ? t("usageModel.unassignedFolder") : known || (isOpaqueId ? t("usageModel.archivedProject") : pid);
    const prev = projectSums.get(key);
    projectSums.set(key, { name, tokens: (prev?.tokens ?? 0) + tokens });
  }

  const models: UsageModelRank[] = [...modelSums.entries()]
    .map(([key, tokens]) => {
      const m = modelMeta.get(key);
      return {
        key,
        name: modelDisplayName(key, m?.name),
        provider: (m?.provider || inferProviderFromModelKey(key)).toLowerCase(),
        tokens,
      };
    })
    .sort((a, b) => b.tokens - a.tokens);

  const providerSums = new Map<string, number>();
  for (const m of models) {
    providerSums.set(m.provider, (providerSums.get(m.provider) ?? 0) + m.tokens);
  }
  const providers: UsageProviderRank[] = [...providerSums.entries()]
    .map(([provider, tokens]) => ({
      provider,
      label: provider === "other" ? t("usageModel.other") : providerName(provider),
      tokens,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const projects: UsageProjectRank[] = [...projectSums.entries()]
    .map(([id, entry]) => ({ id, name: entry.name, tokens: entry.tokens }))
    .sort((a, b) => b.tokens - a.tokens);

  const activeDays = days.filter((d) => dayTotal(d) > 0);
  const pricedActiveDays = activeDays.filter(
    (d) => typeof d.cost === "number" && Number.isFinite(d.cost),
  );
  const rawCost = pricedActiveDays.length > 0 ? sum((d) => d.cost ?? 0) : null;
  const total = coordinator + tasks + outside;
  const impliedUsdPerMillion = rawCost !== null && total > 0 ? rawCost / (total / 1_000_000) : 0;
  let cost: number | null = null;
  let costCoverage: UsageSummary["costCoverage"] = "none";
  if (rawCost !== null && rawCost > 0) {
    cost = rawCost;
    if (
      pricedActiveDays.length < activeDays.length ||
      (total >= 1_000_000 && impliedUsdPerMillion < 0.005)
    ) {
      costCoverage = "partial";
    } else {
      costCoverage = "full";
    }
  }
  const streaks = computeStreaks(days, meta?.today);

  return {
    usedDays: activeDays.length,
    total,
    coordinator,
    tasks,
    outside,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheHit,
    tasksRun: todoSet.size,
    cost,
    pricedDays: pricedActiveDays.length,
    costCoverage,
    currentStreak: streaks.current,
    longestStreak: streaks.longest,
    models,
    providers,
    projects,
    machines: [...machineSums].map(([id, tokens]) => ({ id, tokens })).sort((a, b) => b.tokens - a.tokens),
    tools: [...toolSums].map(([id, tokens]) => ({ id, tokens })).sort((a, b) => b.tokens - a.tokens),
    thinking: sum((d) => d.thinking ?? 0),
    cacheWrite5m: sum((d) => d.cacheWrite5m ?? 0),
    cacheWrite1h: sum((d) => d.cacheWrite1h ?? 0),
  };
}

function formatUsdValue(n: number): string {
  return `$${n >= 100 ? Math.round(n) : n.toFixed(2)}`;
}

export function formatUsageCostSummary(
  summary: Pick<UsageSummary, "total" | "cost" | "costCoverage">,
): { display: string | null; isPartial: boolean } {
  if (summary.costCoverage === "none" || summary.cost === null || !Number.isFinite(summary.cost) || summary.cost <= 0) {
    return { display: null, isPartial: false };
  }
  if (summary.costCoverage === "full") {
    return { display: formatUsdValue(summary.cost), isPartial: false };
  }
  if (summary.total >= 1_000_000 && summary.cost / (summary.total / 1_000_000) < 0.005) {
    return { display: null, isPartial: true };
  }
  return { display: formatUsdValue(summary.cost), isPartial: true };
}
