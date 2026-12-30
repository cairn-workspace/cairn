import type { DailyUsage, DailyUsageDay, OutsideUsageHour, OutsideUsageRow } from '@cairn/shared';
import { localDay } from '@cairn/shared';
import { and, eq, gte, isNull, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, outsideUsage, project } from '../../db/schema.js';

const rowTokens = (row: Pick<OutsideUsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>) =>
  row.input + row.output + row.cacheRead + row.cacheWrite;

export function outsideRowProvider(row: Pick<OutsideUsageRow, 'tool' | 'provider'>): string {
  const provider = row.provider?.trim();
  return provider !== undefined && provider !== '' ? provider : row.tool;
}

export function storeOutsideUsage(
  db: Db,
  machineId: string,
  rows: readonly OutsideUsageRow[],
  reportedAt = 0,
): void {
  const reported = new Map<string, OutsideUsageRow[]>();
  for (const row of rows) {
    const key = `${row.tool} ${row.date}`;
    reported.set(key, [...(reported.get(key) ?? []), row]);
  }
  db.transaction((tx) => {
    for (const group of reported.values()) {
      const [first] = group;
      if (first === undefined) continue;
      const sameDay = and(
        eq(outsideUsage.machineId, machineId),
        eq(outsideUsage.tool, first.tool),
        eq(outsideUsage.date, first.date),
      );
      const stored = tx.select().from(outsideUsage).where(sameDay).all();
      const total = (
        list: readonly Pick<OutsideUsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>[],
      ) => list.reduce((sum, row) => sum + rowTokens(row), 0);
      const storedReportedAt = stored.reduce((max, row) => Math.max(max, row.reportedAt), 0);
      // A newer timestamped report replaces the day even when it counts fewer
      // tokens (corrected logs, pruned history). Older reports (offline
      // backfill arriving late) never overwrite newer data; untimestamped
      // legacy reports keep the non-shrinking rule until a timestamped report lands.
      const newer = reportedAt > storedReportedAt;
      const sameBatchLarger = reportedAt === storedReportedAt && total(group) >= total(stored);
      if (!newer && !sameBatchLarger) continue;
      tx.delete(outsideUsage).where(sameDay).run();
      for (const row of group) {
        tx.insert(outsideUsage)
          .values({
            machineId,
            tool: row.tool,
            provider: outsideRowProvider(row),
            date: row.date,
            model: row.model,
            project: row.project,
            input: row.input,
            output: row.output,
            cacheRead: row.cacheRead,
            cacheWrite: row.cacheWrite,
            costUsd: row.costUsd ?? null,
            thinking: row.thinking ?? null,
            cacheWrite5m: row.cacheWrite5m ?? null,
            cacheWrite1h: row.cacheWrite1h ?? null,
            speed: row.speed ?? null,
            serviceTier: row.serviceTier ?? null,
            originKey: row.originKey ?? '',
            hours: row.hours ?? null,
            reportedAt,
          })
          .onConflictDoNothing()
          .run();
      }
    }
  });
}

export interface OutsideUsageWindow {
  readonly rows: readonly (OutsideUsageRow & { readonly machineId: string })[];
  readonly machines: DailyUsage['machines'];
  readonly projectIds: ReadonlyMap<string, string>;
}

const DAY_MS = 24 * 3_600_000;

/** Shift a YYYY-MM-DD calendar date by whole days without touching local timezone. */
function shiftDay(date: string, delta: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return new Date(ms + delta * DAY_MS).toISOString().slice(0, 10);
}

/** True when a row (via hour buckets or its fallback date) touches one of the window dates. */
export function rowInUsageWindow(
  row: Pick<OutsideUsageRow, 'date' | 'hours'>,
  dates: ReadonlySet<string>,
  tz: string,
): boolean {
  if (row.hours !== undefined && row.hours !== null && Object.keys(row.hours).length > 0) {
    for (const key of Object.keys(row.hours)) {
      if (dates.has(localDay(Number(key), tz))) return true;
    }
    return false;
  }
  return dates.has(row.date);
}

type StoredOutsideRow = OutsideUsageRow & { readonly machineId: string };

/**
 * Dedupe identical sessions reported by more than one machine (synced logs, rsync):
 * rows sharing an originKey are attributed solely to the machine with the larger
 * token total for that session (ties go to the lexicographically smaller machine id).
 * Rows without an originKey (legacy reporters) pass through unchanged.
 */
export function dedupeOriginRows(rows: readonly StoredOutsideRow[]): StoredOutsideRow[] {
  const groups = new Map<string, StoredOutsideRow[]>();
  const passthrough: StoredOutsideRow[] = [];
  for (const row of rows) {
    if (row.originKey !== undefined && row.originKey !== '') {
      groups.set(row.originKey, [...(groups.get(row.originKey) ?? []), row]);
    } else {
      passthrough.push(row);
    }
  }
  const kept = [...passthrough];
  for (const group of groups.values()) {
    const byMachine = new Map<string, StoredOutsideRow[]>();
    for (const row of group) {
      byMachine.set(row.machineId, [...(byMachine.get(row.machineId) ?? []), row]);
    }
    let bestMachine = '';
    let bestTokens = -1;
    for (const [machineId, machineRows] of [...byMachine].sort(([a], [b]) => a.localeCompare(b))) {
      const total = machineRows.reduce((sum, row) => sum + rowTokens(row), 0);
      if (total > bestTokens) {
        bestTokens = total;
        bestMachine = machineId;
      }
    }
    kept.push(...(byMachine.get(bestMachine) ?? []));
  }
  return kept;
}

export function readOutsideUsage(
  db: Db,
  teamId: string,
  from: string,
  to: string,
): OutsideUsageWindow {
  const found = db
    .select({ row: outsideUsage, machineName: machine.name })
    .from(outsideUsage)
    .innerJoin(machine, eq(machine.id, outsideUsage.machineId))
    .where(
      and(
        eq(machine.teamId, teamId),
        gte(outsideUsage.date, shiftDay(from, -2)),
        lte(outsideUsage.date, shiftDay(to, 2)),
      ),
    )
    .all();
  const names = new Map(found.map(({ row, machineName }) => [row.machineId, machineName]));
  const known = db
    .select({ id: project.id, name: project.name })
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .all();
  return {
    rows: found.map(({ row }) => ({
      ...row,
      costUsd: row.costUsd ?? undefined,
      thinking: row.thinking ?? undefined,
      cacheWrite5m: row.cacheWrite5m ?? undefined,
      cacheWrite1h: row.cacheWrite1h ?? undefined,
      speed: row.speed ?? undefined,
      serviceTier: row.serviceTier ?? undefined,
      hours: row.hours ?? undefined,
    })),
    machines: [...names].map(([id, name]) => ({ id, name })),
    projectIds: new Map(known.map((entry) => [entry.name.toLowerCase(), entry.id])),
  };
}

export function outsideProjectId(window: OutsideUsageWindow, name: string): string {
  return window.projectIds.get(name.toLowerCase()) ?? `folder:${name}`;
}

export function outsideModelKey(provider: string, model: string): string {
  const trimmed = model.trim();
  if (trimmed.startsWith(`${provider}:`)) return trimmed;
  if (trimmed.startsWith(`${provider}/`))
    return `${provider}:${trimmed.slice(provider.length + 1)}`;
  return `${provider}:${trimmed}`;
}

export function outsideModelProviders(window: OutsideUsageWindow): Map<string, string> {
  const providers = new Map<string, string>();
  for (const row of window.rows) {
    const provider = outsideRowProvider(row);
    providers.set(outsideModelKey(provider, row.model), provider);
  }
  return providers;
}

interface OutsideSlice {
  date: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  exactCost: number | undefined;
  estimateCost: number;
}

export function addOutsideUsage(
  days: readonly DailyUsageDay[],
  window: OutsideUsageWindow,
  costForRow?: (row: OutsideUsageRow) => number,
  opts?: { tz?: string; dates?: ReadonlySet<string> },
): DailyUsageDay[] {
  const byDate = new Map(days.map((day) => [day.date, structuredClone(day)]));
  for (const row of dedupeOriginRows(window.rows)) {
    const hasHours =
      opts?.tz !== undefined &&
      row.hours !== undefined &&
      row.hours !== null &&
      Object.keys(row.hours).length > 0;
    const slices: OutsideSlice[] = [];
    if (hasHours && opts?.tz !== undefined) {
      // Group hour buckets by query-timezone local day first.
      const byLocalDay = new Map<string, OutsideUsageHour>();
      for (const [hourMs, hour] of Object.entries(row.hours ?? {})) {
        const local = localDay(Number(hourMs), opts.tz);
        if (opts.dates !== undefined && !opts.dates.has(local)) continue;
        const acc = byLocalDay.get(local) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        acc.input += hour.input;
        acc.output += hour.output;
        acc.cacheRead += hour.cacheRead;
        acc.cacheWrite += hour.cacheWrite;
        acc.thinking = (acc.thinking ?? 0) + (hour.thinking ?? 0);
        acc.cacheWrite5m = (acc.cacheWrite5m ?? 0) + (hour.cacheWrite5m ?? 0);
        acc.cacheWrite1h = (acc.cacheWrite1h ?? 0) + (hour.cacheWrite1h ?? 0);
        acc.costUsd = (acc.costUsd ?? 0) + (hour.costUsd ?? 0);
        byLocalDay.set(local, acc);
      }
      for (const [local, acc] of byLocalDay) {
        const exactCost = acc.costUsd ?? 0;
        const hasRowExact = row.costUsd !== undefined && row.costUsd > 0;
        const estimateRow: OutsideUsageRow = {
          ...row,
          input: acc.input,
          output: acc.output,
          cacheRead: acc.cacheRead,
          cacheWrite: acc.cacheWrite,
        };
        slices.push({
          date: local,
          input: acc.input,
          output: acc.output,
          cacheRead: acc.cacheRead,
          cacheWrite: acc.cacheWrite,
          thinking: acc.thinking ?? 0,
          cacheWrite5m: acc.cacheWrite5m ?? 0,
          cacheWrite1h: acc.cacheWrite1h ?? 0,
          // Exact cost-state USD is only counted in the hours that reported it; other hours of
          // the same session rely on those exact figures rather than double-adding estimates.
          exactCost: exactCost > 0 ? exactCost : undefined,
          estimateCost: hasRowExact || exactCost > 0 ? 0 : (costForRow?.(estimateRow) ?? 0),
        });
      }
    } else {
      if (opts?.dates !== undefined && !opts.dates.has(row.date)) continue;
      const costUsd = row.costUsd ?? 0;
      slices.push({
        date: row.date,
        input: row.input,
        output: row.output,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        thinking: row.thinking ?? 0,
        cacheWrite5m: row.cacheWrite5m ?? 0,
        cacheWrite1h: row.cacheWrite1h ?? 0,
        exactCost: costUsd > 0 ? costUsd : undefined,
        estimateCost: costUsd > 0 ? 0 : (costForRow?.(row) ?? 0),
      });
    }
    for (const slice of slices) {
      const tokens = slice.input + slice.output + slice.cacheRead + slice.cacheWrite;
      if (tokens === 0 && (slice.exactCost ?? 0) <= 0 && slice.estimateCost <= 0) continue;
      const day = byDate.get(slice.date) ?? {
        date: slice.date,
        coordinator: 0,
        tasks: 0,
        outside: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        models: {},
        projects: {},
        machines: {},
        tools: {},
        todos: [],
        cost: null,
      };
      const add = (into: Record<string, number>, key: string) => {
        into[key] = (into[key] ?? 0) + tokens;
      };
      day.outside += tokens;
      day.input += slice.input;
      day.output += slice.output;
      day.cacheRead += slice.cacheRead;
      day.cacheWrite += slice.cacheWrite;
      add(day.models, outsideModelKey(outsideRowProvider(row), row.model));
      add(day.projects, outsideProjectId(window, row.project));
      add(day.machines, row.machineId);
      day.tools ??= {};
      add(day.tools, row.tool);
      if (slice.thinking > 0) day.thinking = (day.thinking ?? 0) + slice.thinking;
      if (slice.cacheWrite5m > 0) day.cacheWrite5m = (day.cacheWrite5m ?? 0) + slice.cacheWrite5m;
      if (slice.cacheWrite1h > 0) day.cacheWrite1h = (day.cacheWrite1h ?? 0) + slice.cacheWrite1h;
      const cost = (slice.exactCost ?? 0) + slice.estimateCost;
      if (cost > 0) day.cost = (day.cost ?? 0) + cost;
      byDate.set(slice.date, day);
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
