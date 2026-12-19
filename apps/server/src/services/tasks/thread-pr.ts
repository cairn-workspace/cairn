import {
  type PrMergeState,
  type PrPanelRow,
  type PrPanelState,
  prPanelRowSchema,
} from '@cairn/shared';
import { and, desc, eq, isNull, notInArray, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { threadPr, todo } from '../../db/schema.js';
import { safeParseJson } from '../../lib/safe-json.js';

const _MERGE_STATE_BY_GITHUB: Record<string, PrMergeState> = {
  clean: 'clean',
  has_hooks: 'clean',
  behind: 'behind',
  dirty: 'dirty',
  blocked: 'blocked',
  unstable: 'unstable',
};

const _PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

export const FINISHED_PR_STATES: readonly PrPanelState[] = ['merged', 'closed'];

export interface CheckTally {
  passed: number;
  failed: number;
  running: number;
  total: number;
  failedNames: string[];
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
