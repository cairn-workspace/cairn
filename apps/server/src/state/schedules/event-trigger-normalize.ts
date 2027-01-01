import {
  type EventTriggerFilterRules,
  type EventTriggerSource,
  type ExternalEventTopic,
  isSafeAutomationRegex,
  redactSecrets,
} from '@cairn/shared';
import { newRecordId } from '../../lib/ids.js';

export interface ExternalEventIngestInput {
  source: EventTriggerSource;
  teamId?: string | undefined;
  projectId?: string | undefined;
  targetScheduleId?: string | undefined;
  deliveryId?: string | undefined;
  payload?: unknown;
  headers?: Record<string, string> | undefined;
  parseError?: boolean | undefined;
  now?: number | undefined;
}

export interface NormalizedExternalEvent {
  source: EventTriggerSource;
  topic: ExternalEventTopic | null;
  deliveryId: string;
  actor: string | null;
  repository: string | null;
  projectIdHint: string | null;
  labels: string[];
  title: string;
  body: string;
  text: string;
  summary: string | null;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function extractLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed !== '') out.push(trimmed);
    } else if (item !== null && typeof item === 'object') {
      const name = asString((item as Record<string, unknown>).name);
      if (name !== null) out.push(name);
    }
  }
  return out;
}

function redactSummary(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const redacted = redactSecrets(trimmed.slice(0, 500)).value;
  return typeof redacted === 'string' ? redacted.slice(0, 500) : null;
}

function normalizeGitHubEvent(
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  deliveryId: string,
): NormalizedExternalEvent {
  const ghEvent = (headers['x-github-event'] ?? asString(payload.event) ?? '').toLowerCase();
  const repoObj = asRecord(payload.repository);
  const repository = asString(repoObj.full_name) ?? asString(payload.repository);
  const sender = asRecord(payload.sender);
  const projectIdHint = asString(payload.projectId);

  if (ghEvent === 'issues') {
    const issue = asRecord(payload.issue);
    const title = asString(issue.title) ?? '';
    const body = asString(issue.body) ?? '';
    const actor = asString(sender.login) ?? asString(asRecord(issue.user).login);
    return {
      source: 'github',
      topic: 'github.issue',
      deliveryId,
      actor,
      repository,
      projectIdHint,
      labels: extractLabels(issue.labels),
      title,
      body,
      text: `${title}\n${body}`.trim(),
      summary: redactSummary(title || `GitHub issue event on ${repository ?? 'unknown'}`),
    };
  }
  if (ghEvent === 'pull_request') {
    const pr = asRecord(payload.pull_request);
    const title = asString(pr.title) ?? '';
    const body = asString(pr.body) ?? '';
    const actor = asString(sender.login) ?? asString(asRecord(pr.user).login);
    return {
      source: 'github',
      topic: 'github.pull_request',
      deliveryId,
      actor,
      repository,
      projectIdHint,
      labels: extractLabels(pr.labels),
      title,
      body,
      text: `${title}\n${body}`.trim(),
      summary: redactSummary(title || `GitHub PR event on ${repository ?? 'unknown'}`),
    };
  }
  if (ghEvent === 'issue_comment') {
    const issue = asRecord(payload.issue);
    const comment = asRecord(payload.comment);
    const title = asString(issue.title) ?? '';
    const body = asString(comment.body) ?? '';
    const actor = asString(asRecord(comment.user).login) ?? asString(sender.login);
    return {
      source: 'github',
      topic: 'github.issue_comment',
      deliveryId,
      actor,
      repository,
      projectIdHint,
      labels: extractLabels(issue.labels),
      title,
      body,
      text: `${title}\n${body}`.trim(),
      summary: redactSummary(body || title || `GitHub issue comment on ${repository ?? 'unknown'}`),
    };
  }
  if (ghEvent === 'pull_request_review') {
    const pr = asRecord(payload.pull_request);
    const review = asRecord(payload.review);
    const title = asString(pr.title) ?? '';
    const body = asString(review.body) ?? '';
    const state = asString(review.state) ?? '';
    const actor = asString(asRecord(review.user).login) ?? asString(sender.login);
    return {
      source: 'github',
      topic: 'github.pull_request_review',
      deliveryId,
      actor,
      repository,
      projectIdHint,
      labels: extractLabels(pr.labels),
      title,
      body,
      text: `${title}\n${state}\n${body}`.trim(),
      summary: redactSummary(body || `${title || 'GitHub PR review'} (${state || 'submitted'})`),
    };
  }
  if (ghEvent === 'pull_request_review_comment') {
    const pr = asRecord(payload.pull_request);
    const comment = asRecord(payload.comment);
    const title = asString(pr.title) ?? '';
    const body = asString(comment.body) ?? '';
    const actor = asString(asRecord(comment.user).login) ?? asString(sender.login);
    return {
      source: 'github',
      topic: 'github.pull_request_review_comment',
      deliveryId,
      actor,
      repository,
      projectIdHint,
      labels: extractLabels(pr.labels),
      title,
      body,
      text: `${title}\n${body}`.trim(),
      summary: redactSummary(
        body || title || `GitHub PR review comment on ${repository ?? 'unknown'}`,
      ),
    };
  }
  if (ghEvent === 'check_run') {
    const run = asRecord(payload.check_run);
    const title = asString(run.name) ?? '';
    const body = asString(run.conclusion) ?? asString(run.status) ?? '';
    return {
      source: 'github',
      topic: 'github.check_run',
      deliveryId,
      actor: asString(sender.login),
      repository,
      projectIdHint,
      labels: body !== '' ? [body] : [],
      title,
      body,
      text: `${title}\n${body}`.trim(),
      summary: redactSummary(`${title} (${body || 'pending'})`),
    };
  }
  if (ghEvent === 'workflow_run') {
    const run = asRecord(payload.workflow_run);
    const title = asString(run.name) ?? '';
    const body = asString(run.conclusion) ?? asString(run.status) ?? '';
    return {
      source: 'github',
      topic: 'github.workflow_run',
      deliveryId,
      actor: asString(sender.login),
      repository,
      projectIdHint,
      labels: body !== '' ? [body] : [],
      title,
      body,
      text: `${title}\n${body}`.trim(),
      summary: redactSummary(`${title} (${body || 'pending'})`),
    };
  }
  return {
    source: 'github',
    topic: null,
    deliveryId,
    actor: asString(sender.login),
    repository,
    projectIdHint,
    labels: [],
    title: '',
    body: '',
    text: '',
    summary: redactSummary(ghEvent !== '' ? `GitHub ${ghEvent}` : 'GitHub event'),
  };
}

function normalizeSlackEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
): NormalizedExternalEvent {
  const event = asRecord(payload.event);
  const text = asString(event.text) ?? asString(payload.text) ?? '';
  const actor =
    asString(event.user) ?? asString(payload.user_name) ?? asString(payload.user) ?? null;
  const eventType = (asString(event.type) ?? '').toLowerCase();
  const isMention = eventType === 'app_mention' || text.toLowerCase().includes('@coordinator');
  return {
    source: 'slack',
    topic: isMention ? 'slack.mention' : null,
    deliveryId,
    actor,
    repository: asString(payload.repository),
    projectIdHint: asString(payload.projectId) ?? asString(event.projectId),
    labels: [],
    title: '',
    body: text,
    text,
    summary: redactSummary(text || 'Slack event'),
  };
}

function normalizeWeChatEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
): NormalizedExternalEvent {
  const text =
    asString(payload.content) ?? asString(payload.text) ?? asString(payload.message) ?? '';
  const actor =
    asString(payload.from_user) ??
    asString(payload.fromUser) ??
    asString(payload.sender) ??
    asString(payload.user);
  const isMention = text.toLowerCase().includes('@coordinator');
  return {
    source: 'wechat',
    topic: isMention ? 'wechat.mention' : null,
    deliveryId,
    actor,
    repository: asString(payload.repository),
    projectIdHint: asString(payload.projectId),
    labels: [],
    title: '',
    body: text,
    text,
    summary: redactSummary(text || 'WeChat event'),
  };
}

function normalizeLinearEvent(
  payload: Record<string, unknown>,
  deliveryId: string,
): NormalizedExternalEvent {
  const linearType = (asString(payload.type) ?? '').toLowerCase();
  const data = asRecord(payload.data);
  const actorObj = asRecord(payload.actor);
  const creatorObj = asRecord(data.creator);
  const actor =
    asString(actorObj.name) ??
    asString(actorObj.email) ??
    asString(creatorObj.name) ??
    asString(payload.actor);
  const title = asString(data.title) ?? '';
  const body = asString(data.description) ?? asString(data.body) ?? '';
  const topic: ExternalEventTopic | null =
    linearType === 'issue' ? 'linear.issue' : linearType === 'comment' ? 'linear.comment' : null;
  return {
    source: 'linear',
    topic,
    deliveryId,
    actor,
    repository: asString(payload.repository),
    projectIdHint: asString(payload.projectId) ?? asString(data.projectId),
    labels: extractLabels(data.labels),
    title,
    body,
    text: `${title}\n${body}`.trim(),
    summary: redactSummary(title || body || `Linear ${linearType || 'event'}`),
  };
}

export function normalizeExternalEvent(
  input: ExternalEventIngestInput,
  deliveryId: string,
): NormalizedExternalEvent {
  const payload = asRecord(input.payload);
  const headers = input.headers ?? {};
  switch (input.source) {
    case 'github':
      return normalizeGitHubEvent(payload, headers, deliveryId);
    case 'slack':
      return normalizeSlackEvent(payload, deliveryId);
    case 'wechat':
      return normalizeWeChatEvent(payload, deliveryId);
    case 'linear':
      return normalizeLinearEvent(payload, deliveryId);
  }
}

export function evaluateEventTriggerRules(
  rules: EventTriggerFilterRules | undefined,
  event: Pick<NormalizedExternalEvent, 'labels' | 'actor' | 'text'>,
): boolean {
  if (rules === undefined) return true;
  const lowerLabels = event.labels.map((item) => item.toLowerCase());
  if (rules.label !== undefined && !lowerLabels.includes(rules.label.toLowerCase())) {
    return false;
  }
  if (rules.labels !== undefined && rules.labels.length > 0) {
    const anyLabel = rules.labels.some((item) => lowerLabels.includes(item.toLowerCase()));
    if (!anyLabel) return false;
  }
  if (rules.from_users !== undefined && rules.from_users.length > 0) {
    const actor = event.actor?.toLowerCase();
    if (actor === undefined || !rules.from_users.some((u) => u.toLowerCase() === actor)) {
      return false;
    }
  }
  if (rules.pattern !== undefined) {
    if (!isSafeAutomationRegex(rules.pattern)) return false;
    if (!new RegExp(rules.pattern, 'i').test(event.text)) return false;
  }
  if (rules.exclude_contains !== undefined && rules.exclude_contains.length > 0) {
    const lowerText = event.text.toLowerCase();
    if (rules.exclude_contains.some((needle) => lowerText.includes(needle.toLowerCase()))) {
      return false;
    }
  }
  return true;
}

export function resolveDeliveryId(input: ExternalEventIngestInput): string {
  const headers = input.headers ?? {};
  const payload = asRecord(input.payload);
  const explicit =
    asString(input.deliveryId) ??
    asString(headers['x-cairn-delivery']) ??
    asString(headers['x-github-delivery']) ??
    asString(headers['linear-delivery']) ??
    asString(headers['x-slack-request-id']) ??
    asString(payload.event_id) ??
    asString(payload.msg_id) ??
    asString(payload.msgId) ??
    asString(payload.webhookId);
  return explicit ?? newRecordId();
}
