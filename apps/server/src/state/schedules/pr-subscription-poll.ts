import type { PrSubscriptionSpec, ScheduleTriggerSpec } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { automationDeliveryLog, project, schedule } from '../../db/schema.js';
import {
  type FetchLike,
  type GithubCheckRun,
  type GithubPrCommentItem,
  type GithubPrReviewItem,
  type GithubPullPanel,
  githubCommitCheckRuns,
  githubPullIssueComments,
  githubPullPanel,
  githubPullReviewComments,
  githubPullReviews,
} from '../../lib/github.js';
import type { AppToken, UserToken } from '../../lib/github-token.js';
import { newRecordId } from '../../lib/ids.js';
import {
  type CheckTally,
  checkTallyOf,
  latestCheckRunsByName,
} from '../../runtime/tasks/thread-pr.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import { githubRepoOfProject } from '../../state/projects/git.js';
import type { TeamStreamHub } from '../../system/events.js';
import { ingestExternalEventTrigger, isScheduleTargetActive } from './event-triggers.js';
import { serializePrUnmergeablePayload, unmergeableReasonOf } from './pr-unmergeable.js';
import { clearScheduleDueEvent, notifyScheduleClock } from './schedules.js';

const FAILED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  'failure',
  'timed_out',
  'action_required',
  'startup_failure',
]);

export interface PrSubscriptionPollTarget {
  readonly scheduleId: string;
  readonly teamId: string;
  readonly projectId: string | null;
  readonly createdAt: number;
  readonly prNumber: number;
  readonly owner: string;
  readonly repo: string;
  readonly fullName: string;
  readonly mode: 'subscription' | 'merge_only';
  readonly subscription?: PrSubscriptionSpec;
}

export interface PrSubscriptionPollCaches {
  readonly pulls: Map<
    string,
    { etag: string | null; pull: GithubPullPanel; autoMergeSha?: string | null }
  >;
  readonly checks: Map<string, { sha: string; etag: string | null; runs: GithubCheckRun[] }>;
  readonly issueComments: Map<string, { etag: string | null; items: GithubPrCommentItem[] }>;
  readonly reviews: Map<string, { etag: string | null; items: GithubPrReviewItem[] }>;
  readonly reviewComments: Map<string, { etag: string | null; items: GithubPrCommentItem[] }>;
}

export interface PrSubscriptionPollTally {
  watched: number;
  read: number;
  notModified: number;
  unreadable: number;
}

function splitFullRepo(fullName: string): { owner: string; repo: string } | null {
  const slash = fullName.indexOf('/');
  if (slash <= 0 || slash === fullName.length - 1) return null;
  return { owner: fullName.slice(0, slash), repo: fullName.slice(slash + 1) };
}

function extractMergeOnlyPrTarget(
  triggerSpec: ScheduleTriggerSpec | null,
): { prNumber: number; repo?: string } | null {
  if (
    triggerSpec === null ||
    triggerSpec.prSubscription !== undefined ||
    triggerSpec.source !== 'github' ||
    triggerSpec.topic !== 'github.pull_request'
  ) {
    return null;
  }
  const all = triggerSpec.filter?.all;
  if (!Array.isArray(all)) return null;
  let actionClosed = false;
  let mergedTrue = false;
  let prNumber: number | null = null;
  let repo: string | undefined;
  for (const clause of all) {
    if (clause.path === 'action' && clause.equals === 'closed') actionClosed = true;
    else if (clause.path === 'pull_request.merged' && clause.equals === true) mergedTrue = true;
    else if (
      clause.path === 'pull_request.number' &&
      typeof clause.equals === 'number' &&
      Number.isInteger(clause.equals) &&
      clause.equals > 0
    ) {
      prNumber = clause.equals;
    } else if (
      clause.path === 'repository.full_name' &&
      typeof clause.equals === 'string' &&
      clause.equals.trim() !== ''
    ) {
      repo = clause.equals.trim();
    }
  }
  if (!actionClosed || !mergedTrue || prNumber === null) return null;
  return repo !== undefined ? { prNumber, repo } : { prNumber };
}

function resolveRepoForSchedule(
  db: Db,
  row: typeof schedule.$inferSelect,
  explicitRepo?: string,
): { owner: string; repo: string; fullName: string } | null {
  if (explicitRepo !== undefined && explicitRepo.trim() !== '') {
    const clean = explicitRepo.trim();
    const split = splitFullRepo(clean);
    if (split !== null) return { ...split, fullName: clean.toLowerCase() };
  }
  if (row.projectId !== null) {
    const proj = db.select().from(project).where(eq(project.id, row.projectId)).get();
    const ref = proj ? githubRepoOfProject(proj) : null;
    if (ref !== null) {
      return {
        owner: ref.owner,
        repo: ref.repo,
        fullName: `${ref.owner}/${ref.repo}`.toLowerCase(),
      };
    }
  }
  return null;
}

export function listActivePrSubscriptionTargets(
  db: Db,
  teamId: string,
): PrSubscriptionPollTarget[] {
  const rows = db
    .select()
    .from(schedule)
    .where(
      and(
        eq(schedule.teamId, teamId),
        eq(schedule.kind, 'event'),
        eq(schedule.enabled, true),
        isNull(schedule.pausedReason),
      ),
    )
    .all();

  const targets: PrSubscriptionPollTarget[] = [];
  for (const row of rows) {
    if (!isScheduleTargetActive(db, row)) continue;
    const prSub = row.triggerSpec?.prSubscription;
    if (prSub !== undefined) {
      const repoRef = resolveRepoForSchedule(db, row, prSub.repo);
      if (repoRef === null) continue;
      targets.push({
        scheduleId: row.id,
        teamId: row.teamId,
        projectId: row.projectId,
        createdAt: row.createdAt ?? 0,
        prNumber: prSub.prNumber,
        owner: repoRef.owner,
        repo: repoRef.repo,
        fullName: repoRef.fullName,
        mode: 'subscription',
        subscription: prSub,
      });
      continue;
    }
    const mergeOnly = extractMergeOnlyPrTarget(row.triggerSpec);
    if (mergeOnly !== null) {
      const repoRef = resolveRepoForSchedule(db, row, mergeOnly.repo);
      if (repoRef === null) continue;
      targets.push({
        scheduleId: row.id,
        teamId: row.teamId,
        projectId: row.projectId,
        createdAt: row.createdAt ?? 0,
        prNumber: mergeOnly.prNumber,
        owner: repoRef.owner,
        repo: repoRef.repo,
        fullName: repoRef.fullName,
        mode: 'merge_only',
      });
    }
  }
  return targets;
}

function alreadyRoutedDelivery(db: Db, scheduleId: string, deliveryId: string): boolean {
  return (
    db
      .select({ id: automationDeliveryLog.id })
      .from(automationDeliveryLog)
      .where(
        and(
          eq(automationDeliveryLog.scheduleId, scheduleId),
          eq(automationDeliveryLog.deliveryId, deliveryId),
          eq(automationDeliveryLog.status, 'routed'),
        ),
      )
      .get() !== undefined
  );
}

function disableSchedule(db: Db, hub: TeamStreamHub, scheduleId: string): void {
  const row = db
    .select({ todoId: schedule.todoId })
    .from(schedule)
    .where(eq(schedule.id, scheduleId))
    .get();
  db.update(schedule)
    .set({ enabled: false, nextRunAt: null, lastWebhookPayload: null })
    .where(eq(schedule.id, scheduleId))
    .run();
  if (row?.todoId != null) {
    const updated = getTodo({ db }, row.todoId);
    if (updated !== null) hub.publishTodoDoc(updated.teamId, updated);
  }
}

export async function pollPrSubscriptionTargets(deps: {
  readonly db: Db;
  readonly hub: TeamStreamHub;
  readonly fetchImpl: FetchLike;
  readonly getToken: (owner: string, repo: string) => Promise<AppToken | UserToken | null>;
  readonly targets: readonly PrSubscriptionPollTarget[];
  readonly caches: PrSubscriptionPollCaches;
  readonly sweepPulls: Map<string, GithubPullPanel | null>;
  readonly sweepChecks: Map<string, { checkTally: CheckTally; runs: GithubCheckRun[] } | null>;
  readonly now: number;
  readonly tally: PrSubscriptionPollTally;
}): Promise<void> {
  const { db, hub, fetchImpl, getToken, targets, caches, sweepPulls, sweepChecks, now, tally } =
    deps;

  const getPull = async (
    target: PrSubscriptionPollTarget,
    token: AppToken | UserToken | null,
    key: string,
  ): Promise<GithubPullPanel | null> => {
    if (sweepPulls.has(key)) return sweepPulls.get(key) ?? null;
    const cached = caches.pulls.get(key);
    const page = await githubPullPanel(
      fetchImpl,
      token,
      target.owner,
      target.repo,
      target.prNumber,
      {
        etag: cached?.etag ?? null,
      },
    );
    if (page === null) {
      tally.unreadable += 1;
      sweepPulls.set(key, null);
      return null;
    }
    let pull = page.pull;
    if (page.notModified) {
      tally.notModified += 1;
      pull = cached?.pull ?? null;
    } else if (pull !== null) {
      const prevAutoMergeSha = cached?.autoMergeSha ?? null;
      const autoMergeSha =
        pull.autoMerge === true && pull.headSha !== null
          ? pull.headSha
          : prevAutoMergeSha === pull.headSha
            ? prevAutoMergeSha
            : null;
      caches.pulls.set(key, { etag: page.etag, pull, autoMergeSha });
    }
    if (pull === null) {
      tally.unreadable += 1;
    } else {
      tally.read += 1;
    }
    sweepPulls.set(key, pull);
    return pull;
  };

  const getChecks = async (
    target: PrSubscriptionPollTarget,
    token: AppToken | UserToken | null,
    key: string,
    headSha: string,
  ): Promise<{ checkTally: CheckTally; runs: GithubCheckRun[] } | null> => {
    const memoKey = `${key}@${headSha}`;
    if (sweepChecks.has(memoKey)) return sweepChecks.get(memoKey) ?? null;
    const cached = caches.checks.get(key);
    const etag = cached?.sha === headSha ? cached.etag : null;
    const page = await githubCommitCheckRuns(fetchImpl, token, target.owner, target.repo, headSha, {
      etag,
    });
    if (page === null) {
      sweepChecks.set(memoKey, null);
      return null;
    }
    if (page.notModified && cached?.sha === headSha) {
      tally.notModified += 1;
      const value = { checkTally: checkTallyOf(cached.runs), runs: cached.runs };
      sweepChecks.set(memoKey, value);
      return value;
    }
    caches.checks.set(key, { sha: headSha, etag: page.etag, runs: page.checkRuns });
    const value = { checkTally: checkTallyOf(page.checkRuns), runs: page.checkRuns };
    sweepChecks.set(memoKey, value);
    return value;
  };

  for (const target of targets) {
    const freshRow = db.select().from(schedule).where(eq(schedule.id, target.scheduleId)).get();
    if (!freshRow?.enabled || freshRow.pausedReason !== null) continue;
    const sub = freshRow.triggerSpec?.prSubscription;
    if (target.mode === 'subscription' && sub !== undefined && sub.wakeCount >= sub.maxWakes) {
      disableSchedule(db, hub, target.scheduleId);
      continue;
    }

    tally.watched += 1;
    const key = `${target.teamId}:${target.fullName}#${target.prNumber}`;
    const token = await getToken(target.owner, target.repo);
    const pull = await getPull(target, token, key);
    if (pull === null) continue;

    if (pull.merged) {
      const deliveryId = `poll:pr-sub:${target.scheduleId}:merged:${pull.headSha ?? 'unknown'}`;
      if (target.mode === 'merge_only') {
        db.update(schedule)
          .set({ lastWebhookPayload: null })
          .where(eq(schedule.id, target.scheduleId))
          .run();
        ingestExternalEventTrigger(
          { db, hub },
          {
            source: 'github',
            teamId: target.teamId,
            projectId: target.projectId ?? undefined,
            targetScheduleId: target.scheduleId,
            deliveryId,
            headers: { 'x-github-event': 'pull_request' },
            payload: {
              action: 'closed',
              repository: { full_name: target.fullName },
              pull_request: {
                number: target.prNumber,
                merged: true,
                title: pull.title,
                head: { sha: pull.headSha },
              },
            },
            now,
          },
        );
      } else if (sub?.events.includes('merged')) {
        if (!alreadyRoutedDelivery(db, target.scheduleId, deliveryId)) {
          ingestExternalEventTrigger(
            { db, hub },
            {
              source: 'github',
              teamId: target.teamId,
              projectId: target.projectId ?? undefined,
              targetScheduleId: target.scheduleId,
              deliveryId,
              headers: { 'x-github-event': 'pull_request' },
              payload: {
                action: 'closed',
                repository: { full_name: target.fullName },
                pull_request: {
                  number: target.prNumber,
                  merged: true,
                  title: pull.title,
                  head: { sha: pull.headSha },
                },
              },
              now,
            },
          );
        }
      } else {
        disableSchedule(db, hub, target.scheduleId);
      }
      continue;
    }

    if (pull.state === 'closed') {
      disableSchedule(db, hub, target.scheduleId);
      continue;
    }

    const headSha = pull.headSha ?? '';
    const watchesMerge = target.mode === 'merge_only' || sub?.events.includes('merged') === true;
    if (watchesMerge) {
      const cachedPull = caches.pulls.get(key);
      const leftMergeQueue =
        headSha !== '' && cachedPull?.autoMergeSha === headSha && pull.autoMerge === false;
      const prLabel = `${target.fullName}#${target.prNumber}`;
      const unmergeableReason = unmergeableReasonOf({ prLabel, pull, leftMergeQueue });
      if (unmergeableReason !== null) {
        const deliveryId = `poll:pr-sub:${target.scheduleId}:unmergeable:${headSha || 'unknown'}`;
        if (!alreadyRoutedDelivery(db, target.scheduleId, deliveryId)) {
          if (target.mode === 'subscription') {
            ingestExternalEventTrigger(
              { db, hub },
              {
                source: 'github',
                teamId: target.teamId,
                projectId: target.projectId ?? undefined,
                targetScheduleId: target.scheduleId,
                deliveryId,
                headers: { 'x-github-event': 'pull_request' },
                payload: {
                  action: 'unmergeable',
                  repository: { full_name: target.fullName },
                  unmergeable_reason: unmergeableReason,
                  pull_request: {
                    number: target.prNumber,
                    merged: false,
                    title: pull.title,
                    head: { sha: pull.headSha },
                  },
                },
                now,
              },
            );
          } else {
            db.transaction((tx) => {
              tx.update(schedule)
                .set({
                  nextRunAt: now,
                  retryNotBefore: null,
                  lastTriggerKey: deliveryId,
                  lastWebhookPayload: serializePrUnmergeablePayload(
                    unmergeableReason,
                    pull.headSha,
                  ),
                })
                .where(eq(schedule.id, target.scheduleId))
                .run();
              clearScheduleDueEvent(tx, target.scheduleId);
              tx.insert(automationDeliveryLog)
                .values({
                  id: newRecordId(),
                  teamId: target.teamId,
                  projectId: target.projectId,
                  scheduleId: target.scheduleId,
                  source: 'github',
                  topic: 'github.pull_request',
                  deliveryId,
                  status: 'routed',
                  reason: null,
                  actor: null,
                  repository: target.fullName,
                  summary: unmergeableReason,
                  createdAt: now,
                })
                .run();
            });
            notifyScheduleClock(db);
          }
        }
      }
    }

    if (target.mode === 'merge_only' || sub === undefined) continue;
    if (headSha !== '' && sub.headSha !== headSha) {
      ingestExternalEventTrigger(
        { db, hub },
        {
          source: 'github',
          teamId: target.teamId,
          projectId: target.projectId ?? undefined,
          targetScheduleId: target.scheduleId,
          deliveryId: `poll:pr-sub:${target.scheduleId}:sync:${headSha}`,
          headers: { 'x-github-event': 'pull_request' },
          payload: {
            action: 'synchronize',
            repository: { full_name: target.fullName },
            pull_request: {
              number: target.prNumber,
              title: pull.title,
              head: { sha: headSha },
            },
          },
          now,
        },
      );
    }

    const wantsFailed = sub.events.includes('check_failed');
    const wantsPassed = sub.events.includes('checks_passed');
    if (headSha !== '' && (wantsFailed || wantsPassed)) {
      const checkResult = await getChecks(target, token, key, headSha);
      if (checkResult !== null) {
        const latest = latestCheckRunsByName(checkResult.runs);
        if (wantsFailed) {
          const failedRuns = latest
            .filter(
              (run) =>
                run.status === 'completed' &&
                FAILED_CHECK_CONCLUSIONS.has((run.conclusion ?? '').toLowerCase()),
            )
            .sort((a, b) => a.name.localeCompare(b.name));
          for (const run of failedRuns) {
            const deliveryId = `poll:pr-sub:${target.scheduleId}:check_failed:${headSha}:${run.name}:${run.conclusion ?? 'failure'}`;
            if (alreadyRoutedDelivery(db, target.scheduleId, deliveryId)) continue;
            ingestExternalEventTrigger(
              { db, hub },
              {
                source: 'github',
                teamId: target.teamId,
                projectId: target.projectId ?? undefined,
                targetScheduleId: target.scheduleId,
                deliveryId,
                headers: { 'x-github-event': 'check_run' },
                payload: {
                  action: 'completed',
                  repository: { full_name: target.fullName },
                  check_run: {
                    id: run.id,
                    name: run.name,
                    status: run.status,
                    conclusion: run.conclusion,
                    head_sha: headSha,
                    pull_requests: [{ number: target.prNumber, head: { sha: headSha } }],
                  },
                  sender: { login: 'github-actions[bot]' },
                },
                now,
              },
            );
          }
        }
        const { checkTally } = checkResult;
        if (
          wantsPassed &&
          checkTally.total > 0 &&
          checkTally.running === 0 &&
          checkTally.failed === 0 &&
          checkTally.passed === checkTally.total
        ) {
          const deliveryId = `poll:pr-sub:${target.scheduleId}:checks_passed:${headSha}`;
          if (!alreadyRoutedDelivery(db, target.scheduleId, deliveryId)) {
            ingestExternalEventTrigger(
              { db, hub },
              {
                source: 'github',
                teamId: target.teamId,
                projectId: target.projectId ?? undefined,
                targetScheduleId: target.scheduleId,
                deliveryId,
                headers: { 'x-github-event': 'check_run' },
                payload: {
                  action: 'completed',
                  repository: { full_name: target.fullName },
                  check_run: {
                    name: `All ${checkTally.total} checks passed`,
                    status: 'completed',
                    conclusion: 'success',
                    head_sha: headSha,
                    pull_requests: [{ number: target.prNumber, head: { sha: headSha } }],
                  },
                  sender: { login: 'github-actions[bot]' },
                },
                now,
              },
            );
          }
        }
      }
    }

    const wantsComment = sub.events.includes('comment');
    const wantsReview = sub.events.includes('review');
    if (wantsComment) {
      const cached = caches.issueComments.get(key);
      const page = await githubPullIssueComments(
        fetchImpl,
        token,
        target.owner,
        target.repo,
        target.prNumber,
        { etag: cached?.etag ?? null },
      );
      if (page !== null) {
        const items = page.notModified ? (cached?.items ?? []) : page.items;
        if (page.notModified) tally.notModified += 1;
        else caches.issueComments.set(key, { etag: page.etag, items });
        for (const item of items) {
          if (item.createdAt !== null && item.createdAt < target.createdAt) continue;
          const deliveryId = `poll:pr-sub:${target.scheduleId}:issue_comment:${item.id}`;
          if (alreadyRoutedDelivery(db, target.scheduleId, deliveryId)) continue;
          ingestExternalEventTrigger(
            { db, hub },
            {
              source: 'github',
              teamId: target.teamId,
              projectId: target.projectId ?? undefined,
              targetScheduleId: target.scheduleId,
              deliveryId,
              headers: { 'x-github-event': 'issue_comment' },
              payload: {
                action: 'created',
                repository: { full_name: target.fullName },
                issue: {
                  number: target.prNumber,
                  title: pull.title,
                  pull_request: { url: pull.htmlUrl ?? '' },
                },
                comment: {
                  id: item.id,
                  body: item.body,
                  author_association: item.authorAssociation,
                  user: { login: item.author },
                },
                sender: { login: item.author },
              },
              now,
            },
          );
        }
      }
    }

    if (wantsComment || wantsReview) {
      const cached = caches.reviewComments.get(key);
      const page = await githubPullReviewComments(
        fetchImpl,
        token,
        target.owner,
        target.repo,
        target.prNumber,
        { etag: cached?.etag ?? null },
      );
      if (page !== null) {
        const items = page.notModified ? (cached?.items ?? []) : page.items;
        if (page.notModified) tally.notModified += 1;
        else caches.reviewComments.set(key, { etag: page.etag, items });
        for (const item of items) {
          if (item.createdAt !== null && item.createdAt < target.createdAt) continue;
          const deliveryId = `poll:pr-sub:${target.scheduleId}:review_comment:${item.id}`;
          if (alreadyRoutedDelivery(db, target.scheduleId, deliveryId)) continue;
          ingestExternalEventTrigger(
            { db, hub },
            {
              source: 'github',
              teamId: target.teamId,
              projectId: target.projectId ?? undefined,
              targetScheduleId: target.scheduleId,
              deliveryId,
              headers: { 'x-github-event': 'pull_request_review_comment' },
              payload: {
                action: 'created',
                repository: { full_name: target.fullName },
                pull_request: {
                  number: target.prNumber,
                  title: pull.title,
                  head: { sha: headSha },
                },
                comment: {
                  id: item.id,
                  body: item.body,
                  author_association: item.authorAssociation,
                  user: { login: item.author },
                },
                sender: { login: item.author },
              },
              now,
            },
          );
        }
      }
    }

    if (wantsReview) {
      const cached = caches.reviews.get(key);
      const page = await githubPullReviews(
        fetchImpl,
        token,
        target.owner,
        target.repo,
        target.prNumber,
        { etag: cached?.etag ?? null },
      );
      if (page !== null) {
        const items = page.notModified ? (cached?.items ?? []) : page.items;
        if (page.notModified) tally.notModified += 1;
        else caches.reviews.set(key, { etag: page.etag, items });
        for (const item of items) {
          if (item.submittedAt !== null && item.submittedAt < target.createdAt) continue;
          const deliveryId = `poll:pr-sub:${target.scheduleId}:review:${item.id}`;
          if (alreadyRoutedDelivery(db, target.scheduleId, deliveryId)) continue;
          ingestExternalEventTrigger(
            { db, hub },
            {
              source: 'github',
              teamId: target.teamId,
              projectId: target.projectId ?? undefined,
              targetScheduleId: target.scheduleId,
              deliveryId,
              headers: { 'x-github-event': 'pull_request_review' },
              payload: {
                action: 'submitted',
                repository: { full_name: target.fullName },
                pull_request: {
                  number: target.prNumber,
                  title: pull.title,
                  head: { sha: headSha },
                },
                review: {
                  id: item.id,
                  state: item.state,
                  body: item.body,
                  author_association: item.authorAssociation,
                  user: { login: item.author },
                },
                sender: { login: item.author },
              },
              now,
            },
          );
        }
      }
    }
  }
}
