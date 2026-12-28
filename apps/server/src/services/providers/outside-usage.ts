import type { DailyUsage, DailyUsageDay, OutsideUsageRow } from '@cairn/shared';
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
      and(eq(machine.teamId, teamId), gte(outsideUsage.date, from), lte(outsideUsage.date, to)),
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

export function addOutsideUsage(
  days: readonly DailyUsageDay[],
  window: OutsideUsageWindow,
  costForRow?: (row: OutsideUsageRow) => number,
): DailyUsageDay[] {
  const byDate = new Map(days.map((day) => [day.date, structuredClone(day)]));
  for (const row of window.rows) {
    const tokens = rowTokens(row);
    const day = byDate.get(row.date) ?? {
      date: row.date,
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
    day.input += row.input;
    day.output += row.output;
    day.cacheRead += row.cacheRead;
    day.cacheWrite += row.cacheWrite;
    add(day.models, outsideModelKey(outsideRowProvider(row), row.model));
    add(day.projects, outsideProjectId(window, row.project));
    add(day.machines, row.machineId);
    day.tools ??= {};
    add(day.tools, row.tool);
    if (row.thinking !== undefined) day.thinking = (day.thinking ?? 0) + row.thinking;
    if (row.cacheWrite5m !== undefined)
      day.cacheWrite5m = (day.cacheWrite5m ?? 0) + row.cacheWrite5m;
    if (row.cacheWrite1h !== undefined)
      day.cacheWrite1h = (day.cacheWrite1h ?? 0) + row.cacheWrite1h;
    // Exact cost-state USD wins for models that report it; other models use catalog rates.
    const cost =
      row.costUsd !== undefined && row.costUsd > 0 ? row.costUsd : (costForRow?.(row) ?? 0);
    if (cost > 0) day.cost = (day.cost ?? 0) + cost;
    byDate.set(row.date, day);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
