import type {
  AccountVendor,
  Locale,
  MachineAccountEntry,
  MachineAccountUsageWindow,
  QuotaRecapAccount,
  QuotaRecapConsumer,
  QuotaUsageRecap,
} from '@cairn/shared';
import { and, eq, gte, inArray, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefThread,
  chiefTurnUsage,
  type machine,
  session,
  todo,
  todoRun,
  workerUsageMinute,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

const HOUR_MS = 3_600_000;
const DEFAULT_WINDOW_HOURS = 5;
const MAX_TOP_CONSUMERS = 3;
const MAX_ACCOUNTS = 6;
const SEVEN_DAY_MS = 7 * 24 * HOUR_MS;

export interface BuildQuotaRecapInput {
  readonly teamId: string;
  readonly vendor: AccountVendor;
  readonly accountIds: readonly string[];
  readonly machineRow?: Pick<typeof machine.$inferSelect, 'id' | 'name' | 'capabilities'> | null;
  readonly nextAccount?: MachineAccountEntry | null;
  readonly windowHours?: number;
  readonly now?: number;
  readonly limitedModel?: string;
  readonly limitReason?: string;
}

interface ConsumerAccum {
  kind: 'task' | 'coordinator';
  id: string;
  title: string;
  seqNum?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  modelTokens: Map<string, number>;
}

function normalizedAccountIds(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of raw) {
    const trimmed = id.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function windowDurationOf(w: MachineAccountUsageWindow): number {
  if (typeof w.durationMs === 'number' && Number.isFinite(w.durationMs) && w.durationMs > 0) {
    return w.durationMs;
  }
  const lower = w.name.toLowerCase();
  if (lower.includes('5') && (lower.includes('h') || lower.includes('时'))) return 5 * HOUR_MS;
  if (lower.includes('7') || lower.includes('week') || lower.includes('周')) return SEVEN_DAY_MS;
  return Number.POSITIVE_INFINITY;
}

function pickPrimaryWindow(
  windows: readonly MachineAccountUsageWindow[] | undefined,
): MachineAccountUsageWindow | undefined {
  const byDuration = [...(windows ?? [])].sort((a, b) => windowDurationOf(a) - windowDurationOf(b));
  return byDuration.findLast((w) => w.usedPercent >= 100) ?? byDuration[0];
}

function pickWeeklyWindow(
  windows: readonly MachineAccountUsageWindow[] | undefined,
): MachineAccountUsageWindow | undefined {
  if (!windows || windows.length === 0) return undefined;
  return windows.find((w) => {
    const lower = w.name.toLowerCase();
    return (
      lower.includes('7') ||
      lower.includes('week') ||
      lower.includes('周') ||
      (typeof w.durationMs === 'number' && w.durationMs >= 6 * 24 * HOUR_MS)
    );
  });
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function dominantModel(modelTokens: Map<string, number>): string | undefined {
  let bestModel: string | undefined;
  let bestTotal = -1;
  for (const [model, total] of modelTokens) {
    if (total > bestTotal) {
      bestTotal = total;
      bestModel = model;
    }
  }
  if (bestModel === undefined) return undefined;
  const slash = bestModel.indexOf('/');
  return slash > 0 ? bestModel.slice(slash + 1) : bestModel;
}

function buildAccountSnapshots(
  input: BuildQuotaRecapInput,
  accountIds: readonly string[],
): QuotaRecapAccount[] {
  const pool = input.machineRow?.capabilities?.accounts?.[input.vendor]?.accounts ?? [];
  const snapshots: QuotaRecapAccount[] = [];
  for (const id of accountIds.slice(0, MAX_ACCOUNTS)) {
    const entry = pool.find((a) => a.id === id);
    if (entry === undefined) {
      snapshots.push({ accountId: id, label: id });
      continue;
    }
    const primary = pickPrimaryWindow(entry.usage?.windows);
    const weekly = pickWeeklyWindow(entry.usage?.windows);
    snapshots.push({
      accountId: entry.id,
      label: entry.label?.trim() || entry.identity?.trim() || entry.id,
      ...(entry.identity?.trim() ? { identity: entry.identity.trim() } : {}),
      ...(primary?.name ? { windowName: primary.name } : {}),
      ...(primary?.durationMs ? { windowDurationMs: primary.durationMs } : {}),
      ...(primary !== undefined ? { usedPercent: clampPercent(primary.usedPercent) } : {}),
      ...(primary?.resetsAt ? { resetsAt: primary.resetsAt } : {}),
      ...(weekly !== undefined && weekly !== primary
        ? { weeklyLeftPercent: clampPercent(100 - weekly.usedPercent) }
        : {}),
    });
  }
  return snapshots;
}

function mergeUsage(
  target: Map<string, ConsumerAccum>,
  key: string,
  meta: { kind: 'task' | 'coordinator'; id: string; title: string; seqNum?: number },
  row: {
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  },
): void {
  let acc = target.get(key);
  if (acc === undefined) {
    acc = {
      kind: meta.kind,
      id: meta.id,
      title: meta.title,
      ...(meta.seqNum !== undefined ? { seqNum: meta.seqNum } : {}),
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      modelTokens: new Map(),
    };
    target.set(key, acc);
  }
  const input = Math.max(0, Number(row.input) || 0);
  const output = Math.max(0, Number(row.output) || 0);
  const cacheRead = Math.max(0, Number(row.cacheRead) || 0);
  const cacheWrite = Math.max(0, Number(row.cacheWrite) || 0);
  acc.input += input;
  acc.output += output;
  acc.cacheRead += cacheRead;
  acc.cacheWrite += cacheWrite;
  const rowTotal = input + output + cacheRead + cacheWrite;
  if (rowTotal > 0 && row.model.trim() !== '') {
    acc.modelTokens.set(row.model, (acc.modelTokens.get(row.model) ?? 0) + rowTotal);
  }
}

export function buildAccountQuotaRecap(db: Db, input: BuildQuotaRecapInput): QuotaUsageRecap {
  const windowHours = input.windowHours ?? DEFAULT_WINDOW_HOURS;
  const now = input.now ?? nowMs();
  const cutoff = now - windowHours * HOUR_MS;
  const ids = normalizedAccountIds(input.accountIds);
  const accounts = buildAccountSnapshots(input, ids);
  const nextPrimary = pickPrimaryWindow(input.nextAccount?.usage?.windows);
  const nextAccountLabel =
    input.nextAccount?.label?.trim() ||
    input.nextAccount?.identity?.trim() ||
    input.nextAccount?.id ||
    undefined;
  const nextAccountLeftPercent =
    nextPrimary !== undefined ? clampPercent(100 - nextPrimary.usedPercent) : undefined;

  if (ids.length === 0) {
    return {
      windowHours,
      totalTokens: 0,
      consumerCount: 0,
      accounts,
      topConsumers: [],
      ...(nextAccountLabel !== undefined ? { nextAccountLabel } : {}),
      ...(nextAccountLeftPercent !== undefined ? { nextAccountLeftPercent } : {}),
      ...(input.limitedModel !== undefined && input.limitedModel.trim() !== ''
        ? { limitedModel: input.limitedModel.trim() }
        : {}),
      ...(input.limitReason !== undefined && input.limitReason.trim() !== ''
        ? { limitReason: input.limitReason.trim() }
        : {}),
    };
  }

  const consumers = new Map<string, ConsumerAccum>();

  const chiefRows = db
    .select({
      threadId: chiefTurnUsage.threadId,
      title: chiefThread.title,
      model: chiefTurnUsage.model,
      input: chiefTurnUsage.input,
      output: chiefTurnUsage.output,
      cacheRead: chiefTurnUsage.cacheRead,
      cacheWrite: chiefTurnUsage.cacheWrite,
    })
    .from(chiefTurnUsage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefTurnUsage.threadId))
    .where(
      and(
        eq(chiefThread.teamId, input.teamId),
        inArray(chiefTurnUsage.accountId, ids),
        gte(chiefTurnUsage.firstReportAt, cutoff),
      ),
    )
    .all();

  for (const row of chiefRows) {
    mergeUsage(
      consumers,
      `coordinator:${row.threadId}`,
      {
        kind: 'coordinator',
        id: row.threadId,
        title: row.title?.trim() || 'Coordinator 主对话',
      },
      row,
    );
  }

  const workerRows = db
    .select({
      sessionId: session.id,
      model: workerUsageMinute.model,
      input: workerUsageMinute.input,
      output: workerUsageMinute.output,
      cacheRead: workerUsageMinute.cacheRead,
      cacheWrite: workerUsageMinute.cacheWrite,
    })
    .from(workerUsageMinute)
    .innerJoin(session, eq(session.id, workerUsageMinute.sessionId))
    .where(
      and(
        eq(session.teamId, input.teamId),
        inArray(workerUsageMinute.accountId, ids),
        gte(workerUsageMinute.minuteAt, cutoff),
      ),
    )
    .all();

  const sessionIds = [...new Set(workerRows.map((r) => r.sessionId))];
  const todoBySession = new Map<string, { id: string; title: string; seqNum: number | null }>();
  if (sessionIds.length > 0) {
    const directTodos = db
      .select({
        sessionId: todo.latestBuildId,
        id: todo.id,
        title: todo.title,
        seqNum: todo.seqNum,
      })
      .from(todo)
      .where(and(eq(todo.teamId, input.teamId), inArray(todo.latestBuildId, sessionIds)))
      .all();
    for (const t of directTodos) {
      if (t.sessionId !== null) {
        todoBySession.set(t.sessionId, { id: t.id, title: t.title, seqNum: t.seqNum });
      }
    }

    const missingSessionIds = sessionIds.filter((sid) => !todoBySession.has(sid));
    if (missingSessionIds.length > 0) {
      const viaRuns = db
        .select({
          sessionId: todoRun.runId,
          id: todo.id,
          title: todo.title,
          seqNum: todo.seqNum,
        })
        .from(todoRun)
        .innerJoin(todo, eq(todo.id, todoRun.todoId))
        .where(
          and(
            eq(todo.teamId, input.teamId),
            or(
              inArray(todoRun.runId, missingSessionIds),
              inArray(todo.latestBuildId, missingSessionIds),
            ),
          ),
        )
        .all();
      for (const t of viaRuns) {
        if (!todoBySession.has(t.sessionId)) {
          todoBySession.set(t.sessionId, { id: t.id, title: t.title, seqNum: t.seqNum });
        }
      }
    }
  }

  for (const row of workerRows) {
    const linked = todoBySession.get(row.sessionId);
    const id = linked?.id ?? row.sessionId;
    const title = linked?.title?.trim() || '后台任务';
    mergeUsage(
      consumers,
      `task:${id}`,
      {
        kind: 'task',
        id,
        title,
        ...(linked?.seqNum != null && linked.seqNum > 0 ? { seqNum: linked.seqNum } : {}),
      },
      row,
    );
  }

  const ranked = [...consumers.values()]
    .map((acc) => ({
      acc,
      totalTokens: acc.input + acc.output + acc.cacheRead + acc.cacheWrite,
    }))
    .filter((entry) => entry.totalTokens > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const totalTokensAll = ranked.reduce((sum, entry) => sum + entry.totalTokens, 0);
  const topConsumers: QuotaRecapConsumer[] = ranked
    .slice(0, MAX_TOP_CONSUMERS)
    .map(({ acc, totalTokens }) => {
      const model = dominantModel(acc.modelTokens);
      return {
        kind: acc.kind,
        id: acc.id,
        title: acc.title,
        ...(acc.seqNum !== undefined ? { seqNum: acc.seqNum } : {}),
        ...(model !== undefined ? { model } : {}),
        input: acc.input,
        output: acc.output,
        cacheRead: acc.cacheRead,
        cacheWrite: acc.cacheWrite,
        totalTokens,
        sharePercent: totalTokensAll > 0 ? clampPercent((totalTokens / totalTokensAll) * 100) : 0,
      };
    });

  return {
    windowHours,
    totalTokens: totalTokensAll,
    consumerCount: ranked.length,
    accounts,
    topConsumers,
    ...(nextAccountLabel !== undefined ? { nextAccountLabel } : {}),
    ...(nextAccountLeftPercent !== undefined ? { nextAccountLeftPercent } : {}),
    ...(input.limitedModel !== undefined && input.limitedModel.trim() !== ''
      ? { limitedModel: input.limitedModel.trim() }
      : {}),
    ...(input.limitReason !== undefined && input.limitReason.trim() !== ''
      ? { limitReason: input.limitReason.trim() }
      : {}),
  };
}

const SNIPPET_TITLE_CHARS = 24;

function shortTitle(title: string): string {
  const chars = [...title];
  return chars.length > SNIPPET_TITLE_CHARS
    ? `${chars.slice(0, SNIPPET_TITLE_CHARS - 1).join('')}…`
    : title;
}

export function formatQuotaRecapNotificationSnippet(
  recap: QuotaUsageRecap,
  locale: Locale,
): string | null {
  if (recap.topConsumers.length === 0) return null;
  const parts = recap.topConsumers
    .slice(0, 2)
    .map((c) => `${shortTitle(c.title)} (${c.sharePercent}%)`);
  return locale === 'en' ? `Top usage: ${parts.join(', ')}` : `主要消耗：${parts.join('、')}`;
}
