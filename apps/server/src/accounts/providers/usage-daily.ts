import { type DailyUsage, type DailyUsageDay, type DailyUsageModel, localDay } from '@cairn/shared';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { TASK_USAGE_OWNERS } from '../../services/tasks/task-usage-owners.js';
import { loadTeamModelCatalog, resolveTeamModelEntry } from './model-catalog.js';
import {
  addOutsideUsage,
  outsideModelProviders,
  outsideProjectId,
  outsideRowProvider,
  readOutsideUsage,
  rowInUsageWindow,
} from './outside-usage.js';
import { catalogModelCost } from './provider-catalog.js';
import { costFromRates, ratesForModel, type TokenCounts } from './token-usage-cost.js';

const SLOT_MS = 15 * 60_000;
const PREFILTER_SLACK_MS = 26 * 3_600_000;

interface SlotRow extends TokenCounts {
  coordinator: number;
  slot: number;
  model: string;
  projectId: string | null;
  todoId: string | null;
}

function windowDates(now: number, days: number, tz: string): { dates: Set<string>; from: number } {
  const [y = 1970, m = 1, d = 1] = localDay(now, tz).split('-').map(Number);
  const dates = new Set<string>();
  for (let back = 0; back < days; back += 1) {
    dates.add(new Date(Date.UTC(y, m - 1, d - back)).toISOString().slice(0, 10));
  }
  return { dates, from: Date.UTC(y, m - 1, d - (days - 1)) - PREFILTER_SLACK_MS };
}

const TYPES = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

function usageSlots(db: Db, teamId: string, from: number, to: number): SlotRow[] {
  const sums = (expr: (type: string) => string) =>
    sql.raw(TYPES.map((type) => `sum(${expr(type)}) AS ${type}`).join(', '));
  return db.all<SlotRow>(sql`
    WITH
    chief_legacy AS (
      SELECT ctu.threadId AS threadId, ct.projectId AS projectId, ctu.model AS model,
        ctu.accountId AS accountId, ctu.firstReportAt AS at,
        ctu.input AS input, ctu.output AS output, ctu.cacheRead AS cacheRead,
        ctu.cacheWrite AS cacheWrite
      FROM chief_turn_usage ctu
      JOIN chief_thread ct ON ct.id = ctu.threadId AND ct.teamId = ${teamId}
    ),
    chief_legacy_by_key AS (
      SELECT threadId, model, accountId, ${sums((type) => type)}
      FROM chief_legacy GROUP BY threadId, model, accountId
    )
    SELECT 1 AS coordinator, at / ${SLOT_MS} AS slot, model AS model,
      projectId AS projectId, NULL AS todoId, ${sums((type) => type)}
    FROM chief_legacy WHERE at >= ${from} AND at <= ${to}
    GROUP BY 2, 3, 4
    UNION ALL
    SELECT 1, ct.createdAt / ${SLOT_MS}, tu.model, ct.projectId, NULL,
      ${sums((type) => `max(0, tu.${type} - coalesce(l.${type}, 0))`)}
    FROM token_usage tu
    JOIN chief_thread ct ON ct.id = tu.buildId AND ct.teamId = ${teamId}
    LEFT JOIN chief_legacy_by_key l ON l.threadId = tu.buildId AND l.model = tu.model AND l.accountId = tu.accountId
    WHERE ct.createdAt >= ${from} AND ct.createdAt <= ${to}
    GROUP BY 2, 3, 4
    UNION ALL
    SELECT 0, s.createdAt / ${SLOT_MS}, tu.model, coalesce(td.projectId, s.projectId), td.id,
      ${sums((type) => `tu.${type}`)}
    FROM token_usage tu
    JOIN session s ON s.id = tu.buildId AND s.teamId = ${teamId} AND s.kind = 'worker'
    LEFT JOIN ${TASK_USAGE_OWNERS} o ON o.ownerId = s.id
    LEFT JOIN todo td ON td.id = o.todoId AND td.teamId = ${teamId}
    WHERE s.createdAt >= ${from} AND s.createdAt <= ${to}
    GROUP BY 2, 3, 4, 5
    UNION ALL
    SELECT 0, b.createdAt / ${SLOT_MS}, tu.model, td.projectId, td.id,
      ${sums((type) => `tu.${type}`)}
    FROM token_usage tu
    JOIN build b ON b.id = tu.buildId
    JOIN todo td ON td.id = b.todoId AND td.teamId = ${teamId}
    WHERE NOT EXISTS (SELECT 1 FROM session s WHERE s.id = tu.buildId)
      AND b.createdAt >= ${from} AND b.createdAt <= ${to}
    GROUP BY 2, 3, 4, 5
  `);
}

interface DayAcc {
  date: string;
  coordinator: number;
  tasks: number;
  types: TokenCounts;
  models: Map<string, TokenCounts>;
  projects: Map<string, number>;
  todos: Set<string>;
}

const zero = (): TokenCounts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function addTo(acc: TokenCounts, row: TokenCounts) {
  for (const type of TYPES) acc[type] += row[type];
}

function modelLabels(
  db: Db,
  teamId: string,
  keys: readonly string[],
  outsideProviders: ReadonlyMap<string, string>,
): DailyUsageModel[] {
  const catalog = loadTeamModelCatalog(db, teamId, { includeBuiltins: false });
  return keys.map((key) => {
    const outsideProvider = outsideProviders.get(key);
    if (outsideProvider !== undefined) {
      const separator = key.indexOf(':');
      return {
        key,
        name: separator > 0 ? key.slice(separator + 1) : key,
        provider: outsideProvider,
      };
    }
    const resolved = resolveTeamModelEntry(catalog, key, null, { formatFallback: false });
    return {
      key,
      name: resolved.modelName,
      provider: resolved.providerLabel ?? '',
    };
  });
}

export function dailyUsage(
  db: Db,
  teamId: string,
  { days, tz, now }: { days: number; tz: string; now: number },
): DailyUsage {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
  } catch {
    throw new HttpError(400, `unknown time zone ${tz}`);
  }
  const { dates, from } = windowDates(now, days, tz);
  const byDate = new Map<string, DayAcc>();
  for (const row of usageSlots(db, teamId, from, now)) {
    const tokens = row.input + row.output + row.cacheRead + row.cacheWrite;
    if (tokens <= 0) continue;
    const date = localDay(row.slot * SLOT_MS, tz);
    if (!dates.has(date)) continue;
    const day = byDate.get(date) ?? {
      date,
      coordinator: 0,
      tasks: 0,
      types: zero(),
      models: new Map(),
      projects: new Map(),
      todos: new Set(),
    };
    if (row.coordinator === 1) day.coordinator += tokens;
    else day.tasks += tokens;
    addTo(day.types, row);
    const model = day.models.get(row.model) ?? zero();
    addTo(model, row);
    day.models.set(row.model, model);
    if (row.projectId !== null)
      day.projects.set(row.projectId, (day.projects.get(row.projectId) ?? 0) + tokens);
    if (row.todoId !== null) day.todos.add(row.todoId);
    byDate.set(date, day);
  }
  const accs = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const modelKeys = [...new Set(accs.flatMap((day) => [...day.models.keys()]))].sort();
  const rates = new Map(modelKeys.map((key) => [key, ratesForModel(db, teamId, key)]));
  const cairnDays: DailyUsageDay[] = accs.map((day) => {
    let cost: number | null = null;
    for (const [key, counts] of day.models) {
      const rate = rates.get(key);
      if (rate !== undefined) {
        cost = (cost ?? 0) + costFromRates(counts, rate).costTotal;
      }
    }
    return {
      date: day.date,
      coordinator: Math.round(day.coordinator),
      tasks: Math.round(day.tasks),
      outside: 0,
      input: Math.round(day.types.input),
      output: Math.round(day.types.output),
      cacheRead: Math.round(day.types.cacheRead),
      cacheWrite: Math.round(day.types.cacheWrite),
      models: Object.fromEntries(
        [...day.models].map(([key, counts]) => [
          key,
          Math.round(counts.input + counts.output + counts.cacheRead + counts.cacheWrite),
        ]),
      ),
      projects: Object.fromEntries(
        [...day.projects].map(([id, tokens]) => [id, Math.round(tokens)]),
      ),
      machines: {},
      todos: [...day.todos].sort(),
      cost,
    };
  });
  const shown = [...dates].sort();
  const outside = readOutsideUsage(db, teamId, shown[0] ?? '', shown.at(-1) ?? '');
  const filteredOutside = {
    ...outside,
    rows: outside.rows.filter((row) => rowInUsageWindow(row, dates, tz)),
  };
  const result = addOutsideUsage(
    cairnDays,
    filteredOutside,
    (row) => {
      const rates = catalogModelCost(outsideRowProvider(row), row.model);
      return rates === undefined ? 0 : costFromRates(row, rates).costTotal;
    },
    { tz, dates },
  );
  const outsideProviders = outsideModelProviders(filteredOutside);
  const projectIds = [...new Set(result.flatMap((day) => Object.keys(day.projects)))];
  const folders = new Map(
    filteredOutside.rows.map((row) => [
      outsideProjectId(filteredOutside, row.project),
      row.project,
    ]),
  );
  return {
    days: result,
    models: modelLabels(
      db,
      teamId,
      [...new Set(result.flatMap((day) => Object.keys(day.models)))].sort(),
      outsideProviders,
    ),
    projects: [
      ...(projectIds.length === 0
        ? []
        : db
            .select({ id: project.id, name: project.name })
            .from(project)
            .where(
              and(
                eq(project.teamId, teamId),
                inArray(project.id, projectIds),
                isNull(project.archivedAt),
              ),
            )
            .all()),
      ...[...folders]
        .filter(([id]) => id.startsWith('folder:'))
        .map(([id, name]) => ({ id, name })),
    ],
    machines: outside.machines,
  };
}
