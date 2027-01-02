import { type ExternalEventTopic, type PrSubscriptionSpec, redactSecrets } from '@cairn/shared';
import {
  fenceThirdPartyGithubFeedback,
  type GithubFeedback,
  isAllowedGithubLogin,
} from '../../lib/github-feedback.js';
import { tidyText } from '../../lib/tidy-text.js';
import { asRecord, asString, type NormalizedExternalEvent } from './event-trigger-normalize.js';

const ALLOWED_AUTHOR_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]);

const FAILED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  'failure',
  'timed_out',
  'action_required',
  'startup_failure',
]);

const PASSED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(['success', 'neutral', 'skipped']);

const SELF_COMMENT_MARKER = '<!-- cairn-task:';

export interface PrSubscriptionEventItem {
  deliveryId: string;
  eventKind:
    | 'merged'
    | 'blocked'
    | 'comment'
    | 'review'
    | 'review-comment'
    | 'check_failed'
    | 'checks_passed';
  author: string | null;
  body: string;
  checkName?: string | undefined;
  conclusion?: string | undefined;
  headSha?: string | undefined;
  reviewState?: string | undefined;
  commentId?: number | undefined;
  createdAt: number;
}

export interface PrSubscriptionBatch {
  kind: 'pr_subscription';
  terminal: boolean;
  events: PrSubscriptionEventItem[];
}

export type PrSubscriptionEvaluation =
  | { outcome: 'ignore' }
  | { outcome: 'close' }
  | { outcome: 'update_head'; headSha: string }
  | {
      outcome: 'match';
      item: PrSubscriptionEventItem;
      terminal: boolean;
      debounceMs: number;
    };

function asPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function repoMatches(spec: PrSubscriptionSpec, repository: string | null): boolean {
  if (spec.repo === undefined) return true;
  if (repository === null) return false;
  return spec.repo.trim().toLowerCase() === repository.trim().toLowerCase();
}

function isSelfComment(spec: PrSubscriptionSpec, actor: string | null, body: string): boolean {
  if (body.includes(SELF_COMMENT_MARKER)) return true;
  if (actor === null || spec.selfAuthors === undefined || spec.selfAuthors.length === 0) {
    return false;
  }
  return isAllowedGithubLogin(actor, spec.selfAuthors);
}

function isAuthorAllowed(
  spec: PrSubscriptionSpec,
  actor: string | null,
  authorAssociation: string | null,
  fallbackAllowedLogins: readonly string[],
): boolean {
  if (actor === null) return false;
  if (spec.allowedAuthors !== undefined && spec.allowedAuthors.length > 0) {
    return isAllowedGithubLogin(actor, spec.allowedAuthors);
  }
  if (authorAssociation !== null) {
    return ALLOWED_AUTHOR_ASSOCIATIONS.has(authorAssociation.trim().toUpperCase());
  }
  if (fallbackAllowedLogins.length > 0) {
    return isAllowedGithubLogin(actor, fallbackAllowedLogins);
  }
  return false;
}

function extractMatchingPullRequestFromList(
  pullRequests: unknown,
  prNumber: number,
): { matched: boolean; headSha: string | null } {
  if (!Array.isArray(pullRequests) || pullRequests.length === 0) {
    return { matched: false, headSha: null };
  }
  for (const item of pullRequests) {
    const rec = asRecord(item);
    if (asPositiveInt(rec.number) === prNumber) {
      const head = asRecord(rec.head);
      return { matched: true, headSha: asString(head.sha) };
    }
  }
  return { matched: false, headSha: null };
}

function evaluateCheckEvent(
  spec: PrSubscriptionSpec,
  rawPayload: Record<string, unknown>,
  runObj: Record<string, unknown>,
  deliveryId: string,
  at: number,
): PrSubscriptionEvaluation {
  const action = (asString(rawPayload.action) ?? '').toLowerCase();
  if (action !== '' && action !== 'completed') return { outcome: 'ignore' };
  const status = (asString(runObj.status) ?? '').toLowerCase();
  if (status !== '' && status !== 'completed') return { outcome: 'ignore' };
  const conclusion = (asString(runObj.conclusion) ?? '').toLowerCase();
  const isFailure = FAILED_CHECK_CONCLUSIONS.has(conclusion);
  const isPass = PASSED_CHECK_CONCLUSIONS.has(conclusion);
  if (!isFailure && !isPass) return { outcome: 'ignore' };
  const eventKind = isFailure ? 'check_failed' : 'checks_passed';
  if (!spec.events.includes(eventKind)) return { outcome: 'ignore' };

  const runHeadSha = asString(runObj.head_sha);
  const prList = runObj.pull_requests;
  const fromList = extractMatchingPullRequestFromList(prList, spec.prNumber);
  const hasPrList = Array.isArray(prList) && prList.length > 0;
  if (hasPrList) {
    if (!fromList.matched) return { outcome: 'ignore' };
    if (fromList.headSha !== null && runHeadSha !== null && fromList.headSha !== runHeadSha) {
      return { outcome: 'ignore' };
    }
  } else {
    if (spec.headSha === undefined || runHeadSha === null || runHeadSha !== spec.headSha) {
      return { outcome: 'ignore' };
    }
  }

  if (spec.headSha !== undefined && runHeadSha !== null && runHeadSha !== spec.headSha) {
    return { outcome: 'ignore' };
  }

  const checkName = asString(runObj.name) ?? 'CI check';
  return {
    outcome: 'match',
    terminal: false,
    debounceMs: spec.debounceMs,
    item: {
      deliveryId,
      eventKind,
      author: asString(asRecord(rawPayload.sender).login),
      body: `${checkName} (${conclusion})`,
      checkName,
      conclusion,
      ...(runHeadSha !== null ? { headSha: runHeadSha } : {}),
      createdAt: at,
    },
  };
}

export function evaluatePrSubscriptionEvent(
  spec: PrSubscriptionSpec,
  topic: ExternalEventTopic | null,
  rawPayload: Record<string, unknown>,
  normalized: NormalizedExternalEvent,
  options: {
    readonly at: number;
    readonly fallbackAllowedLogins?: readonly string[] | undefined;
  },
): PrSubscriptionEvaluation {
  if (topic === null || !repoMatches(spec, normalized.repository)) {
    return { outcome: 'ignore' };
  }
  const fallbackAllowedLogins = options.fallbackAllowedLogins ?? [];

  if (topic === 'github.pull_request') {
    const pr = asRecord(rawPayload.pull_request);
    const prNumber = asPositiveInt(pr.number) ?? asPositiveInt(rawPayload.number);
    if (prNumber !== spec.prNumber) return { outcome: 'ignore' };
    const action = (asString(rawPayload.action) ?? '').toLowerCase();
    const headSha = asString(asRecord(pr.head).sha);
    if (action === 'synchronize' || action === 'opened' || action === 'reopened') {
      return headSha !== null ? { outcome: 'update_head', headSha } : { outcome: 'ignore' };
    }
    const blocked =
      action === 'conflict'
        ? 'It has a conflict with its base branch.'
        : action === 'left_merge_queue'
          ? 'It left the merge queue without being merged.'
          : action === 'closed' && pr.merged !== true
            ? 'It was closed without being merged.'
            : null;
    if (blocked !== null && spec.events.includes('merged')) {
      return {
        outcome: 'match',
        terminal: action === 'closed',
        debounceMs: action === 'closed' ? 0 : spec.debounceMs,
        item: {
          deliveryId: normalized.deliveryId,
          eventKind: 'blocked',
          author: null,
          body: blocked,
          ...(headSha !== null ? { headSha } : {}),
          createdAt: options.at,
        },
      };
    }
    if (action === 'closed') {
      if (pr.merged === true && spec.events.includes('merged')) {
        return {
          outcome: 'match',
          terminal: true,
          debounceMs: 0,
          item: {
            deliveryId: normalized.deliveryId,
            eventKind: 'merged',
            author: normalized.actor,
            body: asString(pr.title) ?? `PR #${spec.prNumber} merged`,
            ...(headSha !== null ? { headSha } : {}),
            createdAt: options.at,
          },
        };
      }
      return { outcome: 'close' };
    }
    return { outcome: 'ignore' };
  }

  if (topic === 'github.issue_comment') {
    if (!spec.events.includes('comment')) return { outcome: 'ignore' };
    const action = (asString(rawPayload.action) ?? '').toLowerCase();
    if (action !== '' && action !== 'created') return { outcome: 'ignore' };
    const issue = asRecord(rawPayload.issue);
    if (issue.pull_request === undefined || issue.pull_request === null) {
      return { outcome: 'ignore' };
    }
    if (asPositiveInt(issue.number) !== spec.prNumber) return { outcome: 'ignore' };
    const comment = asRecord(rawPayload.comment);
    const body = asString(comment.body) ?? '';
    const actor = asString(asRecord(comment.user).login) ?? normalized.actor;
    if (body === '' || isSelfComment(spec, actor, body)) return { outcome: 'ignore' };
    if (
      !isAuthorAllowed(spec, actor, asString(comment.author_association), fallbackAllowedLogins)
    ) {
      return { outcome: 'ignore' };
    }
    const commentId = asPositiveInt(comment.id) ?? undefined;
    return {
      outcome: 'match',
      terminal: false,
      debounceMs: spec.debounceMs,
      item: {
        deliveryId: normalized.deliveryId,
        eventKind: 'comment',
        author: actor,
        body,
        ...(commentId !== undefined ? { commentId } : {}),
        createdAt: options.at,
      },
    };
  }

  if (topic === 'github.pull_request_review') {
    if (!spec.events.includes('review')) return { outcome: 'ignore' };
    const action = (asString(rawPayload.action) ?? '').toLowerCase();
    if (action !== '' && action !== 'submitted') return { outcome: 'ignore' };
    const pr = asRecord(rawPayload.pull_request);
    if (asPositiveInt(pr.number) !== spec.prNumber) return { outcome: 'ignore' };
    const review = asRecord(rawPayload.review);
    const reviewState = (asString(review.state) ?? '').toLowerCase();
    const body = asString(review.body) ?? '';
    if (reviewState === 'commented' && body === '') return { outcome: 'ignore' };
    const actor = asString(asRecord(review.user).login) ?? normalized.actor;
    if (isSelfComment(spec, actor, body)) return { outcome: 'ignore' };
    if (!isAuthorAllowed(spec, actor, asString(review.author_association), fallbackAllowedLogins)) {
      return { outcome: 'ignore' };
    }
    const reviewId = asPositiveInt(review.id) ?? undefined;
    return {
      outcome: 'match',
      terminal: false,
      debounceMs: spec.debounceMs,
      item: {
        deliveryId: normalized.deliveryId,
        eventKind: 'review',
        author: actor,
        body: body !== '' ? body : `Review submitted (${reviewState || 'submitted'})`,
        ...(reviewState !== '' ? { reviewState } : {}),
        ...(reviewId !== undefined ? { commentId: reviewId } : {}),
        createdAt: options.at,
      },
    };
  }

  if (topic === 'github.pull_request_review_comment') {
    if (!spec.events.includes('comment') && !spec.events.includes('review')) {
      return { outcome: 'ignore' };
    }
    const action = (asString(rawPayload.action) ?? '').toLowerCase();
    if (action !== '' && action !== 'created') return { outcome: 'ignore' };
    const pr = asRecord(rawPayload.pull_request);
    if (asPositiveInt(pr.number) !== spec.prNumber) return { outcome: 'ignore' };
    const comment = asRecord(rawPayload.comment);
    const body = asString(comment.body) ?? '';
    const actor = asString(asRecord(comment.user).login) ?? normalized.actor;
    if (body === '' || isSelfComment(spec, actor, body)) return { outcome: 'ignore' };
    if (
      !isAuthorAllowed(spec, actor, asString(comment.author_association), fallbackAllowedLogins)
    ) {
      return { outcome: 'ignore' };
    }
    const commentId = asPositiveInt(comment.id) ?? undefined;
    return {
      outcome: 'match',
      terminal: false,
      debounceMs: spec.debounceMs,
      item: {
        deliveryId: normalized.deliveryId,
        eventKind: 'review-comment',
        author: actor,
        body,
        ...(commentId !== undefined ? { commentId } : {}),
        createdAt: options.at,
      },
    };
  }

  if (topic === 'github.check_run') {
    return evaluateCheckEvent(
      spec,
      rawPayload,
      asRecord(rawPayload.check_run),
      normalized.deliveryId,
      options.at,
    );
  }

  if (topic === 'github.workflow_run') {
    return evaluateCheckEvent(
      spec,
      rawPayload,
      asRecord(rawPayload.workflow_run),
      normalized.deliveryId,
      options.at,
    );
  }

  return { outcome: 'ignore' };
}

export function parsePrSubscriptionBatch(raw: string | null): PrSubscriptionBatch | null {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PrSubscriptionBatch>;
    if (parsed.kind !== 'pr_subscription' || !Array.isArray(parsed.events)) return null;
    return {
      kind: 'pr_subscription',
      terminal: parsed.terminal === true,
      events: parsed.events,
    };
  } catch {
    return null;
  }
}

export function appendPrSubscriptionBatch(
  raw: string | null,
  item: PrSubscriptionEventItem,
  terminal: boolean,
): { duplicate: boolean; serialized: string } {
  const existing = parsePrSubscriptionBatch(raw) ?? {
    kind: 'pr_subscription' as const,
    terminal: false,
    events: [],
  };
  if (
    existing.events.some(
      (ev) =>
        ev.deliveryId === item.deliveryId ||
        (item.commentId !== undefined &&
          ev.eventKind === item.eventKind &&
          ev.commentId === item.commentId),
    )
  ) {
    return { duplicate: true, serialized: JSON.stringify(existing) };
  }
  const next: PrSubscriptionBatch = {
    kind: 'pr_subscription',
    terminal: existing.terminal || terminal,
    events: [...existing.events, item],
  };
  return { duplicate: false, serialized: JSON.stringify(next) };
}

export function formatPrSubscriptionWakePrompt(
  basePrompt: string,
  spec: PrSubscriptionSpec,
  batch: PrSubscriptionBatch,
  limitReached: boolean,
): string {
  const sections: string[] = [];
  const prLabel = spec.repo ? `${spec.repo}#${spec.prNumber}` : `PR #${spec.prNumber}`;

  const feedbackItems: GithubFeedback[] = [];
  const checkLines: string[] = [];
  const passedCheckLines: string[] = [];
  const blockedLines: string[] = [];
  let merged = false;

  for (let i = 0; i < batch.events.length; i += 1) {
    const ev = batch.events[i];
    if (ev === undefined) continue;
    if (ev.eventKind === 'merged') {
      merged = true;
    } else if (ev.eventKind === 'blocked') {
      blockedLines.push(`- ${ev.body}`);
    } else if (ev.eventKind === 'check_failed') {
      const safeName = tidyText(redactSecrets(ev.checkName ?? 'CI check').value as string);
      const conclusion = ev.conclusion ?? 'failure';
      const shaSuffix = ev.headSha ? ` on commit ${ev.headSha.slice(0, 12)}` : '';
      checkLines.push(`- ${safeName}: ${conclusion}${shaSuffix}`);
    } else if (ev.eventKind === 'checks_passed') {
      const safeName = tidyText(redactSecrets(ev.checkName ?? 'CI checks').value as string);
      const conclusion = ev.conclusion ?? 'success';
      const shaSuffix = ev.headSha ? ` on commit ${ev.headSha.slice(0, 12)}` : '';
      passedCheckLines.push(`- ${safeName}: ${conclusion}${shaSuffix}`);
    } else {
      feedbackItems.push({
        key: `${ev.eventKind}:${ev.commentId ?? i + 1}`,
        id: ev.commentId ?? i + 1,
        kind: ev.eventKind,
        createdAt: ev.createdAt,
        author: ev.author ?? 'unknown',
        body: ev.body,
      });
    }
  }

  // The note is often written for the merge ("PR 42 landed, verify it").
  if (blockedLines.length > 0 && !merged) {
    sections.push(
      `${prLabel} is not merged:\n${blockedLines.join('\n')}`,
      `Note left with this watch: ${basePrompt}`,
    );
  } else {
    sections.push(basePrompt);
  }
  if (merged) {
    sections.push(`PR ${prLabel} was merged.`);
  }
  if (checkLines.length > 0) {
    sections.push(`Failed checks on ${prLabel}:\n${checkLines.join('\n')}`);
  }
  if (passedCheckLines.length > 0) {
    sections.push(`Checks passed on ${prLabel}:\n${passedCheckLines.join('\n')}`);
  }
  if (feedbackItems.length > 0) {
    sections.push(fenceThirdPartyGithubFeedback(feedbackItems));
  }
  if (limitReached && !batch.terminal) {
    sections.push(
      `This PR subscription reached its wake limit (${spec.maxWakes}/${spec.maxWakes}) and has been paused. Ask the owner before continuing further automated wakes.`,
    );
  }

  return sections.join('\n\n');
}
