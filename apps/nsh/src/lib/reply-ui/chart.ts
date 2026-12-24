import type { UiView } from "./element";

export interface ChartSeries {
  key: string;
  label: string;
  values: (number | null)[];
}

export interface ChartData {
  labels: string[];
  series: ChartSeries[];
}

export const CHART_COLORS = {
  light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"],
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
} as const;

const MAX_SERIES = 8;

export function chartData(view: UiView): ChartData {
  const data = view.list("data");
  const x = view.words("x") || "x";
  const rows = data.map((row, index) => (typeof row === "object" && row !== null ? (row as Record<string, unknown>) : { [x]: index + 1, y: row }));
  const asked = view.attr("y") ?? view.attr("series") ?? "y";
  const series = (Array.isArray(asked) ? asked : [asked]).slice(0, MAX_SERIES).map((one) => {
    const key = typeof one === "object" && one !== null ? String((one as { key?: unknown }).key) : String(one);
    const label = typeof one === "object" && one !== null ? String((one as { label?: unknown }).label ?? key) : key;
    return {
      key,
      label,
      values: rows.map((row) => {
        const value = (row as Record<string, unknown>)[key];
        return value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
      }),
    };
  });
  return { labels: rows.map((row) => String((row as Record<string, unknown>)[x] ?? "")), series };
}

export function niceTicks(low: number, high: number, count = 4): number[] {
  if (!(high > low)) return [low - 1, low, low + 1];
  const raw = (high - low) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((one) => one * power >= raw) ?? 10) * power;
  const ticks: number[] = [];
  for (let value = Math.floor(low / step) * step; value < high + step * 0.999; value += step) ticks.push(Number(value.toPrecision(12)));
  return ticks;
}

export function valueRange(series: ChartSeries[], fromZero: boolean): number[] {
  const values = series.flatMap((one) => one.values.filter((value): value is number => value !== null));
  if (values.length === 0) return [0, 1];
  const low = Math.min(...values);
  const high = Math.max(...values);
  return niceTicks(fromZero ? Math.min(0, low) : low, fromZero ? Math.max(0, high) : high);
}

export function labelStride(count: number, width: number, labelWidth: number): number {
  return Math.max(1, Math.ceil((count * (labelWidth + 10)) / Math.max(1, width)));
}
