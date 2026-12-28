import {
  type DailyUsage,
  type DailyUsageDay,
  type OutsideUsageRow,
  outsideUsageProvider,
} from '@cairn/shared';
import { and, eq, gte, isNull, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, outsideUsage, project } from '../../db/schema.js';

type Counted = Pick<OutsideUsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;
type StoredRow = OutsideUsageRow & { provider: string };

const rowTokens = (row: Counted) => row.input + row.output + row.cacheRead + row.cacheWrite;

export function storeOutsideUsage(
  db: Db,
  machineId: string,
  rows: readonly OutsideUsageRow[],
): void {
  const reported = new Map<string, StoredRow[]>();
  for (const row of rows) {
    const stored: StoredRow = { ...row, provider: outsideUsageProvider(row) };
    const key = `${stored.tool} ${stored.date}`;
    reported.set(key, [...(reported.get(key) ?? []), stored]);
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
      const total = (list: readonly Counted[]) =>
        list.reduce((sum, row) => sum + rowTokens(row), 0);
      if (total(group) < total(stored)) continue;
      tx.delete(outsideUsage).where(sameDay).run();
      for (const row of group) {
        tx.insert(outsideUsage)
          .values({ machineId, ...row })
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
    rows: found.map(({ row }) => row),
    machines: [...names].map(([id, name]) => ({ id, name })),
    projectIds: new Map(known.map((entry) => [entry.name.toLowerCase(), entry.id])),
  };
}

export function outsideProjectId(window: OutsideUsageWindow, name: string): string {
  return window.projectIds.get(name.toLowerCase()) ?? `folder:${name}`;
}

export function addOutsideUsage(
  days: readonly DailyUsageDay[],
  window: OutsideUsageWindow,
  keyFor: (provider: string, model: string) => string,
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
    add(day.models, keyFor(outsideUsageProvider(row), row.model));
    add(day.projects, outsideProjectId(window, row.project));
    add(day.machines, row.machineId);
    byDate.set(row.date, day);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
