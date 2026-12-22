import {
  type PrMergeState,
  type PrPanelRow,
  type PrPanelState,
  prPanelRowSchema,
} from '@cairn/shared';
import { and, desc, eq, isNull, notInArray, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { threadPr, todo } from '../../db/schema.js';
import type { GithubCheckRun } from '../../lib/github.js';
import { nowMs } from '../../lib/ids.js';
import { safeParseJson } from '../../lib/safe-json.js';

const MERGE_STATE_BY_GITHUB: Record<string, PrMergeState> = {
  clean: 'clean',
  has_hooks: 'clean',
  behind: 'behind',
  dirty: 'dirty',
  blocked: 'blocked',
  unstable: 'unstable',
};

const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

export const FINISHED_PR_STATES: readonly PrPanelState[] = ['merged', 'closed'];

export interface CheckTally {
  passed: number;
  failed: number;
  running: number;
  total: number;
  failedNames: string[];
}

export function mergeStateOf(raw: string | null | undefined): PrMergeState {
  if (!raw) return 'unknown';
  return MERGE_STATE_BY_GITHUB[raw.toLowerCase()] ?? 'unknown';
}

export function latestCheckRunsByName(runs: readonly GithubCheckRun[]): GithubCheckRun[] {
  const byName = new Map<string, GithubCheckRun>();
  for (const run of runs) {
    const prev = byName.get(run.name);
    if (prev === undefined) {
      byName.set(run.name, run);
      continue;
    }
    const prevCompleted = prev.completedAt ?? -1;
    const nextCompleted = run.completedAt ?? -1;
    if (
      (run.status !== 'completed' && prev.status === 'completed') ||
      nextCompleted >= prevCompleted
    ) {
      byName.set(run.name, run);
    }
  }
  return [...byName.values()];
}

export function checkTallyOf(runs: readonly GithubCheckRun[]): CheckTally {
  const latest = latestCheckRunsByName(runs);
  let passed = 0;
  let failed = 0;
  let running = 0;
  const failedNames: string[] = [];
  for (const run of latest) {
    if (run.status !== 'completed') {
      running += 1;
    } else if (PASSING_CONCLUSIONS.has((run.conclusion ?? '').toLowerCase())) {
      passed += 1;
    } else {
      failed += 1;
      failedNames.push(run.name);
    }
  }
  failedNames.sort();
  return {
    passed,
    failed,
    running,
    total: latest.length,
    failedNames,
  };
}

export function toPrPanelRow(
  row: typeof threadPr.$inferSelect,
  projectId: string | null,
): PrPanelRow {
  return prPanelRowSchema.parse({
    buildId: row.buildId,
    threadId: row.threadId,
    projectId,
    repo: row.repo,
    number: row.number,
    title: row.title,
    url: row.url,
    state: row.state,
    mergeState: row.mergeState,
    additions: row.additions,
    deletions: row.deletions,
    checks: {
      passed: row.checksPassed,
      failed: row.checksFailed,
      running: row.checksRunning,
      total: row.checksTotal,
      failedNames: (() => {
        const parsed = safeParseJson(row.checksFailedNames);
        return parsed.ok && Array.isArray(parsed.value)
          ? parsed.value.filter((item): item is string => typeof item === 'string')
          : [];
      })(),
    },
    branch: row.headRef,
    base: row.baseRef,
    head: row.head,
    checksReadFor: row.checksReadFor,
    verdict:
      row.verdictResult !== null && row.verdictHead !== null
        ? { result: row.verdictResult, judgedHead: row.verdictHead }
        : null,
    autoFix: row.autoFix,
    mergeWhenReady: row.mergeWhenReady,
    autoArchive: row.autoArchive,
    dismissed: row.dismissed,
    blockedSince: row.blockedSince,
    wakeRounds: row.wakeRounds,
    lastReadAt: row.lastReadAt,
  });
}

export function listThreadPrs(db: Db, query: { teamId: string; threadId?: string }): PrPanelRow[] {
  const rows = db
    .select({ row: threadPr, projectId: todo.projectId })
    .from(threadPr)
    .innerJoin(todo, eq(todo.id, threadPr.threadId))
    .where(
      and(
        eq(threadPr.teamId, query.teamId),
        eq(todo.teamId, query.teamId),
        eq(threadPr.dismissed, false),
        query.threadId !== undefined
          ? eq(threadPr.threadId, query.threadId)
          : or(isNull(todo.archivedAt), notInArray(threadPr.state, [...FINISHED_PR_STATES])),
      ),
    )
    .orderBy(desc(threadPr.updatedAt), desc(threadPr.id))
    .all();
  return rows.map(({ row, projectId }) => toPrPanelRow(row, projectId));
}

export function updateThreadPrAutoFix(
  db: Db,
  input: { teamId: string; buildId: string; autoFix: boolean; now?: number },
): typeof threadPr.$inferSelect | null {
  const now = input.now ?? nowMs();
  const existing = db
    .select()
    .from(threadPr)
    .where(and(eq(threadPr.teamId, input.teamId), eq(threadPr.buildId, input.buildId)))
    .get();
  if (existing === undefined) return null;
  db.update(threadPr)
    .set({ autoFix: input.autoFix, updatedAt: now })
    .where(eq(threadPr.id, existing.id))
    .run();
  return db.select().from(threadPr).where(eq(threadPr.id, existing.id)).get() ?? null;
}
