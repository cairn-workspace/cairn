import type { DailyUsage, DailyUsageDay, OutsideUsageRow } from '@cairn/shared';
import { and, eq, gte, isNull, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, outsideUsage, project } from '../../db/schema.js';

const rowTokens = (row: Pick<OutsideUsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>) =>
  row.input + row.output + row.cacheRead + row.cacheWrite;

export function outsideRowProvider(row: Pick<OutsideUsageRow, 'tool' | 'provider'>): string {
  const raw = row.provider?.trim();
  return (raw && raw !== '' ? raw : row.tool).toLowerCase();
}

export function outsideCanonicalProvider(provider: string): string {
  const lower = provider.trim().toLowerCase();
  return lower === 'claude' ? 'claude-code' : lower;
}

export function outsideBareModel(provider: string, model: string): string {
  const lowerProvider = provider.toLowerCase();
  const lowerModel = model.toLowerCase();
  if (lowerModel.startsWith(`${lowerProvider}/`) || lowerModel.startsWith(`${lowerProvider}:`)) {
    const rest = model.slice(lowerProvider.length + 1);
    if (rest !== '') return rest;
  }
  return model;
}

export function outsideModelKey(provider: string, model: string): string {
  const normalized = provider.trim().toLowerCase();
  const bare = outsideBareModel(normalized, model);
  return `${normalized}:${bare}`;
}

export function storeOutsideUsage(
  db: Db,
  machineId: string,
  rows: readonly OutsideUsageRow[],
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
      const total = (list: readonly OutsideUsageRow[]) =>
        list.reduce((sum, row) => sum + rowTokens(row), 0);
      if (total(group) < total(stored)) continue;
      tx.delete(outsideUsage).where(sameDay).run();
      for (const row of group) {
        tx.insert(outsideUsage)
          .values({ machineId, ...row, provider: outsideRowProvider(row) })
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
    rows: found.map(({ row }) => ({ ...row, provider: outsideRowProvider(row) })),
    machines: [...names].map(([id, name]) => ({ id, name })),
    projectIds: new Map(known.map((entry) => [entry.name.toLowerCase(), entry.id])),
  };
}

export function outsideProjectId(window: OutsideUsageWindow, name: string): string {
  return window.projectIds.get(name.toLowerCase()) ?? `folder:${name}`;
}

export function outsideModelMetadata(
  window: OutsideUsageWindow,
): Map<string, { readonly provider: string; readonly model: string }> {
  const entries = new Map<string, { readonly provider: string; readonly model: string }>();
  for (const row of window.rows) {
    const rawProvider = outsideRowProvider(row);
    const key = outsideModelKey(rawProvider, row.model);
    if (!entries.has(key)) {
      entries.set(key, {
        provider: outsideCanonicalProvider(rawProvider),
        model: outsideBareModel(rawProvider, row.model),
      });
    }
  }
  return entries;
}

export function addOutsideUsage(
  days: readonly DailyUsageDay[],
  window: OutsideUsageWindow,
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
    byDate.set(row.date, day);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
