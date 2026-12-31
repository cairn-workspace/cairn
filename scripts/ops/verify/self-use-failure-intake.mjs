import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildCreateIssueInput } from '../landing/issue-create.mjs';
import { redactString } from './agent-passage.mjs';

export const DEFAULT_REPO = 'cairn-workspace/cairn';
export const DEFAULT_AUTO_FAILURE_ISSUE_TYPE = 'Bug';
export const DEFAULT_AUTO_FAILURE_PRIORITY = 'P2';
export const AUTO_FAILURE_LABEL = 'auto:failure';
export const AUTO_FAILURE_LABEL_COLOR = 'B60205';
export const AUTO_FAILURE_LABEL_DESCRIPTION = 'Auto-tracked failure from self-use-scorecard';
export const DEFAULT_MAX_OPEN_ISSUES = 10;
export const DEFAULT_CLOSE_AFTER_DAYS = 7;
export const DEFAULT_MIN_FAILURE_COUNT = 1;
export const MS_PER_DAY = 86_400_000;
const CLOSED_ISSUE_PAGES = 5;

const MARKER_REGEX =
  /<!--\s*cairn-auto-failure:v1\s+fingerprint=([0-9a-f]{8,64})\s+last_seen=([^\s>]+)[^>]*-->/i;
const COUNT_LINE_REGEX = /^\s*-\s*\*\*(?:Cumulative count|Count):\*\*\s*(\d+)/im;

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatMetricValue(value) {
  if (value === null || value === undefined) return 'n/a';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function truncateText(text, maxLen) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 3))}...`;
}

const EXTERNAL_BILLING_PREFIX_RE = /^\s*billing\s*:/i;
const EXTERNAL_BILLING_BODY_RE =
  /\b(?:credit balance is too low|insufficient credits|out of credits|billing hard limit|billing_hard_limit_reached|billing_not_active|insufficient_quota|payment required|plans\s*&\s*billing|purchase credits|add credits)\b|\bexceeded your current quota\b[^.\n]{0,80}\bbilling\b|\b402\b[^.\n]{0,40}\b(?:payment|billing|credit)\b|余额不足|欠费/i;

export function isExternalBillingFailure(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) return false;
  return EXTERNAL_BILLING_PREFIX_RE.test(rawText) || EXTERNAL_BILLING_BODY_RE.test(rawText);
}

export function normalizeFailureText(rawText) {
  const redacted = redactString(String(rawText ?? ''));
  const normalized = redacted
    .replace(/^([a-z][a-z0-9_-]*:\s*)\d{3}\s+(?=\{)/i, '$1')
    .replace(
      /"(?:request_?id|req_?id|trace_?id|correlation_?id|x-request-id|cf[_-]ray)"\s*:\s*"[^"]*"/gi,
      '"request_id":"<REQ_ID>"',
    )
    .replace(
      /\b(?:request[_-]?id|req[_-]?id|trace[_-]?id|correlation[_-]?id|x-request-id|cf-ray)\s*[=:]\s*[^\s,;"'}\]]+/gi,
      'request_id=<REQ_ID>',
    )
    .replace(
      /\b(?:req|msg|resp|cmpl|chatcmpl|call|toolu|batch|file|ftjob|asst|thread|run)[_-][A-Za-z0-9_-]{8,}\b/g,
      '<PROVIDER_ID>',
    )
    .replace(/"(?:details|param|code)"\s*:\s*null\s*,?\s*/gi, '')
    .replace(/,\s*\}/g, '}')
    .replace(/\s*\}/g, '}')
    .replace(/\{\s+/g, '{')
    .replace(
      /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/gi,
      '<ISO_TS>',
    )
    .replace(/\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<ISO_TS>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s:'",)}\]]+/g, '<TMP_PATH>')
    .replace(
      /(?<=\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|https?:\/\/[^/\s:]+)):\d{2,5}\b/gi,
      ':<PORT>',
    )
    .replace(/\bport\s+\d{2,5}\b/gi, 'port <PORT>')
    .replace(/\b(?:0x)?(?:(?=[0-9a-f]*\d)[0-9a-f]{8,64}|[0-9a-f]{16,64})\b/gi, '<HEX>')
    .replace(/\b\d+(?:\.\d+)?(?=(?:x|ms|s|mb|gb|kb|%)\b)/gi, '<NUM>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return normalized.length > 0 ? normalized : '<unnamed>';
}

export function computeFingerprint(kind, normalizedText) {
  const safeKind = String(kind ?? 'task_failure').trim();
  const safeText = String(normalizedText ?? '<unnamed>');
  return createHash('sha256').update(`${safeKind}\0${safeText}`).digest('hex').slice(0, 12);
}

export function computeCauseImpact(kind, count, options = {}) {
  const safeCount = Math.max(1, Number(count) || 1);
  if (kind === 'slo_breach') return 100 + safeCount * 10;
  if (kind === 'soak_failure') return 80 + safeCount * 10;
  const unnamedBonus = options.unnamed ? 20 : 0;
  return safeCount * 10 + unnamedBonus;
}

export function parseAutoFailureMarker(body) {
  if (typeof body !== 'string' || body.length === 0) return null;
  const match = body.match(MARKER_REGEX);
  if (!match) return null;
  const fingerprint = match[1].toLowerCase();
  const lastSeen = match[2];
  return { fingerprint, lastSeen, lastSeenMs: parseTimestampMs(lastSeen) };
}

const KIND_LINE_REGEX = /^\s*-\s*\*\*Kind:\*\*\s*`([a-z_]+)`/im;

export function parseIssueKind(body) {
  if (typeof body !== 'string') return null;
  return body.match(KIND_LINE_REGEX)?.[1] ?? null;
}

export function indexClosedIssues(closedIssues) {
  const latestByFingerprint = new Map();
  for (const issue of closedIssues ?? []) {
    const marker = parseAutoFailureMarker(issue?.body);
    const closedAtMs = parseTimestampMs(issue?.closedAt);
    if (!marker || closedAtMs === null) continue;
    const known = latestByFingerprint.get(marker.fingerprint);
    if (!known || closedAtMs > known.closedAtMs) {
      latestByFingerprint.set(marker.fingerprint, { number: issue.number, closedAtMs });
    }
  }
  return latestByFingerprint;
}

export function decideFiling(fingerprint, lastOccurrenceMs, closedIndex) {
  const closed = closedIndex.get(fingerprint);
  if (!closed) return { action: 'file' };
  if (lastOccurrenceMs > closed.closedAtMs) {
    return { action: 'file', regressionOf: closed.number, closedAtMs: closed.closedAtMs };
  }
  return { action: 'suppress', closedIssue: closed.number, closedAtMs: closed.closedAtMs };
}

export function parsePreviousCount(body) {
  if (typeof body !== 'string' || body.length === 0) return 0;
  const match = body.match(COUNT_LINE_REGEX);
  if (!match) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function addProdFailureGroup(groups, entry, fallbackNowMs) {
  const rawText = typeof entry.failureText === 'string' ? entry.failureText.trim() : '';
  const unnamed = rawText.length === 0;
  const normalized = unnamed ? '<unnamed>' : normalizeFailureText(rawText);
  const fingerprint = computeFingerprint(entry.kind, normalized);
  const atMs = parseTimestampMs(entry.at) ?? fallbackNowMs;
  const countIncrement = Math.max(1, Number(entry.count) || 1);
  const redactedFailure = redactString(unnamed ? '(no failure text recorded)' : rawText);

  const example = {
    name: entry.name || 'unknown',
    id: entry.id ?? null,
    failureText: redactedFailure,
    models: Array.isArray(entry.models) ? entry.models : [],
    worker: entry.worker ?? null,
    at:
      typeof entry.at === 'string' && entry.at.trim().length > 0
        ? entry.at
        : new Date(atMs).toISOString(),
    atMs,
  };

  const existing = groups.get(fingerprint);
  if (!existing) {
    groups.set(fingerprint, {
      kind: entry.kind,
      fingerprint,
      normalized,
      unnamed,
      summary: unnamed
        ? `${entry.kind}: unnamed failure (missing failureText)`
        : truncateText(redactedFailure, 140),
      count: countIncrement,
      timestamps: entry.hasExplicitTimestamp ? [atMs] : [],
      lastSeenMs: atMs,
      newestExample: example,
    });
    return;
  }

  existing.count += countIncrement;
  if (entry.hasExplicitTimestamp) existing.timestamps.push(atMs);
  if (atMs >= existing.lastSeenMs) {
    existing.lastSeenMs = atMs;
    existing.newestExample = example;
  }
}

export function extractFailureCauses({
  summary,
  rawData = null,
  nowMs = Date.now(),
  thresholds = {},
  diagnostics = null,
}) {
  const minFailureCount = Math.max(
    1,
    Number(thresholds?.minFailureCount ?? DEFAULT_MIN_FAILURE_COUNT) || 1,
  );
  const windowUntilMs = parseTimestampMs(summary?.window?.until) ?? nowMs;
  const prodGroups = new Map();
  let hasRawProdFailures = false;
  let skippedExternalBilling = 0;

  const taskRuns = Array.isArray(rawData?.taskRuns) ? rawData.taskRuns : [];
  for (const run of taskRuns) {
    if (run?.status !== 'failed') continue;
    hasRawProdFailures = true;
    if (isExternalBillingFailure(run.failureText)) {
      skippedExternalBilling += 1;
      continue;
    }
    addProdFailureGroup(
      prodGroups,
      {
        kind: 'task_failure',
        failureText: run.failureText,
        name: run.title || run.todoId || run.id || 'unknown-task',
        id: run.id ?? null,
        models: run.models,
        worker: run.worker ?? null,
        at: run.at ?? null,
        hasExplicitTimestamp: parseTimestampMs(run.at) !== null,
        count: 1,
      },
      windowUntilMs,
    );
  }

  const coordRuns = Array.isArray(rawData?.coordRuns) ? rawData.coordRuns : [];
  for (const run of coordRuns) {
    if (run?.status !== 'failed') continue;
    hasRawProdFailures = true;
    if (isExternalBillingFailure(run.failureText)) {
      skippedExternalBilling += 1;
      continue;
    }
    addProdFailureGroup(
      prodGroups,
      {
        kind: 'coordinator_failure',
        failureText: run.failureText,
        name: run.kind || run.id || 'coordinator',
        id: run.id ?? null,
        models: run.models,
        worker: null,
        at: run.at ?? null,
        hasExplicitTimestamp: parseTimestampMs(run.at) !== null,
        count: 1,
      },
      windowUntilMs,
    );
  }

  if (!hasRawProdFailures && Array.isArray(summary?.topFailures)) {
    for (const item of summary.topFailures) {
      const rawText = Array.isArray(item)
        ? item[0]
        : (item?.failureText ?? item?.cause ?? item?.reason ?? item?.text ?? '');
      const count = Array.isArray(item) ? Number(item[1]) || 1 : Number(item?.count) || 1;
      if (isExternalBillingFailure(rawText)) {
        skippedExternalBilling += count;
        continue;
      }
      const kind = item?.kind === 'coordinator_failure' ? 'coordinator_failure' : 'task_failure';
      addProdFailureGroup(
        prodGroups,
        {
          kind,
          failureText: rawText,
          name: item?.title || item?.name || 'top-failure',
          id: item?.id ?? null,
          models: item?.models ?? (item?.model ? [item.model] : []),
          worker: item?.worker ?? null,
          at: item?.at ?? null,
          hasExplicitTimestamp: parseTimestampMs(item?.at) !== null,
          count,
        },
        windowUntilMs,
      );
    }
  }

  if (diagnostics && typeof diagnostics === 'object') {
    diagnostics.skippedExternalBilling = skippedExternalBilling;
  }

  const causes = [];
  for (const group of prodGroups.values()) {
    if (group.count < minFailureCount) continue;
    causes.push({
      ...group,
      impact: computeCauseImpact(group.kind, group.count, { unnamed: group.unnamed }),
    });
  }

  const sloBreaches = Array.isArray(summary?.productionSlos?.breaches)
    ? summary.productionSlos.breaches
    : [];
  const sloGroups = new Map();
  for (const breach of sloBreaches) {
    const sloName = String(breach?.slo ?? '').trim();
    if (sloName.length === 0) continue;
    const normalized = normalizeFailureText(`slo:${sloName}`);
    const fingerprint = computeFingerprint('slo_breach', normalized);
    const detail = redactString(
      `SLO "${sloName}" breached (actual=${formatMetricValue(breach.actual)}, threshold=${formatMetricValue(breach.threshold)})`,
    );
    const existing = sloGroups.get(fingerprint);
    if (!existing) {
      sloGroups.set(fingerprint, {
        kind: 'slo_breach',
        fingerprint,
        normalized,
        unnamed: false,
        summary: `Production SLO breach: ${sloName}`,
        count: 1,
        timestamps: [windowUntilMs],
        lastSeenMs: windowUntilMs,
        newestExample: {
          name: sloName,
          id: null,
          failureText: detail,
          models: [],
          worker: null,
          at: new Date(windowUntilMs).toISOString(),
          atMs: windowUntilMs,
        },
      });
    } else {
      existing.count += 1;
      existing.timestamps.push(windowUntilMs);
      existing.newestExample.failureText = detail;
    }
  }

  for (const group of sloGroups.values()) {
    causes.push({
      ...group,
      impact: computeCauseImpact('slo_breach', group.count),
    });
  }

  const soakRecent = Array.isArray(summary?.agentSoak?.recent) ? summary.agentSoak.recent : [];
  const latestSoak = soakRecent.at(-1) ?? null;
  const soakFindings = Array.isArray(latestSoak?.findings)
    ? latestSoak.findings
    : Array.isArray(summary?.agentSoak?.latestFindings)
      ? summary.agentSoak.latestFindings
      : [];
  const soakGroups = new Map();
  const soakAtMs = parseTimestampMs(latestSoak?.at) ?? windowUntilMs;
  const soakAtIso = latestSoak?.at ?? new Date(soakAtMs).toISOString();
  for (const finding of soakFindings) {
    const invariant = String(finding?.invariant ?? '').trim();
    if (invariant.length === 0) continue;
    const rawDetail = String(finding?.detail ?? invariant).trim();
    const normalized = normalizeFailureText(`soak:${invariant}:${rawDetail}`);
    const fingerprint = computeFingerprint('soak_failure', normalized);
    const redactedDetail = redactString(rawDetail);
    const repro = typeof finding?.reproCommand === 'string' ? finding.reproCommand.trim() : '';
    const detailText = repro ? `${redactedDetail} | repro: ${repro}` : redactedDetail;
    const existing = soakGroups.get(fingerprint);
    if (!existing) {
      soakGroups.set(fingerprint, {
        kind: 'soak_failure',
        fingerprint,
        normalized,
        unnamed: false,
        summary: `Agent soak ${invariant}: ${truncateText(redactedDetail, 110)}`,
        count: 1,
        timestamps: [soakAtMs],
        lastSeenMs: soakAtMs,
        newestExample: {
          name: `agent-soak:${invariant}`,
          id: null,
          failureText: detailText,
          models: [],
          worker: null,
          at: soakAtIso,
          atMs: soakAtMs,
        },
      });
    } else {
      existing.count += 1;
      existing.timestamps.push(soakAtMs);
    }
  }

  for (const group of soakGroups.values()) {
    causes.push({
      ...group,
      impact: computeCauseImpact('soak_failure', group.count),
    });
  }

  causes.sort((a, b) => {
    if (b.impact !== a.impact) return b.impact - a.impact;
    if (b.count !== a.count) return b.count - a.count;
    return a.fingerprint.localeCompare(b.fingerprint);
  });

  return causes;
}

export function renderIssueTitle(cause, { regressionOf = null } = {}) {
  const regressionTag = regressionOf ? '[regression]' : '';
  return `[auto:failure][${cause.kind}]${regressionTag} ${truncateText(cause.summary, 90)}`;
}

export function renderIssueBody(
  cause,
  { count, impact, lastSeenIso, evidenceCommand, regressionOf = null },
) {
  const modelsText =
    Array.isArray(cause.newestExample?.models) && cause.newestExample.models.length > 0
      ? cause.newestExample.models.join(', ')
      : 'n/a';
  const exampleTime = cause.newestExample?.at || lastSeenIso;
  const exampleName = cause.newestExample?.name || 'unknown';
  const exampleFailure = redactString(
    cause.newestExample?.failureText || '(no failure text recorded)',
  );

  return [
    `<!-- cairn-auto-failure:v1 fingerprint=${cause.fingerprint} last_seen=${lastSeenIso} -->`,
    '',
    '## Failure Summary',
    '',
    `- **Summary:** ${cause.summary}`,
    `- **Kind:** \`${cause.kind}\``,
    `- **Fingerprint:** \`${cause.fingerprint}\``,
    `- **Count:** ${count}`,
    `- **Impact:** ${impact}`,
    `- **Last seen:** ${lastSeenIso}`,
    ...(regressionOf
      ? [`- **Regression of:** #${regressionOf} (closed earlier; this occurrence is newer)`]
      : []),
    '',
    '## Newest Example',
    '',
    `- **Task / Scenario:** ${exampleName}`,
    `- **Failure:** ${exampleFailure}`,
    `- **Models:** ${modelsText}`,
    `- **Time:** ${exampleTime}`,
    '',
    '## Evidence Query',
    '',
    '```bash',
    evidenceCommand,
    '```',
  ].join('\n');
}

function computeNextCumulativeCount(cause, prevCount, prevLastSeenMs) {
  if (prevCount <= 0) return cause.count;
  const hasTimestamps = Array.isArray(cause.timestamps) && cause.timestamps.length > 0;
  let newOccurrences = 0;
  if (prevLastSeenMs === null) {
    newOccurrences = cause.count;
  } else if (hasTimestamps) {
    newOccurrences = cause.timestamps.filter((ts) => ts > prevLastSeenMs).length;
  } else if (cause.lastSeenMs > prevLastSeenMs) {
    newOccurrences = cause.count;
  }
  return Math.max(cause.count, prevCount + newOccurrences);
}

export function deriveFailurePriority(cause) {
  if (!cause) return DEFAULT_AUTO_FAILURE_PRIORITY;
  if (cause.kind === 'slo_breach') return 'P1';
  const text = [cause.summary ?? '', ...(cause.rawExamples ?? [])].join(' ');
  if (/(?:server_crash|memory_growth_unbounded|orphan_process|\bcrash\b)/i.test(text)) {
    return 'P1';
  }
  return DEFAULT_AUTO_FAILURE_PRIORITY;
}

export function createGhIssueClient(repo = DEFAULT_REPO, { runGh: customRunGh = null } = {}) {
  const runGh = (args, options = {}) => {
    if (customRunGh) return String(customRunGh(args, options) ?? '').trim();
    const hasInput = options.input !== undefined;
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      ...(hasInput ? { input: options.input } : {}),
    }).trim();
  };
  let cachedMetadata = null;

  const runGraphql = (query, variables = {}) => {
    const raw = runGh(['api', 'graphql', '--input', '-'], {
      input: JSON.stringify({ query, variables }),
    });
    const parsed = raw.length > 0 ? JSON.parse(raw) : {};
    if (parsed.errors?.length) {
      throw new Error(parsed.errors.map((e) => e.message).join('; '));
    }
    return parsed.data;
  };

  const loadIssueMetadata = () => {
    if (cachedMetadata) return cachedMetadata;
    const [owner, name] = repo.split('/');
    const data = runGraphql(
      `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          id
          issueTypes(first: 20) { nodes { id name } }
          labels(first: 100) { nodes { id name } }
        }
        organization(login: $owner) {
          issueFields(first: 20) {
            nodes {
              ... on IssueFieldSingleSelect { id name options { id name } }
            }
          }
        }
      }`,
      { owner, name },
    );
    cachedMetadata = {
      repositoryId: data.repository.id,
      issueTypes: data.repository.issueTypes.nodes,
      labels: data.repository.labels.nodes,
      issueFields: data.organization.issueFields.nodes,
      parentIssueId: null,
    };
    return cachedMetadata;
  };

  return {
    ensureLabel(
      name = AUTO_FAILURE_LABEL,
      color = AUTO_FAILURE_LABEL_COLOR,
      description = AUTO_FAILURE_LABEL_DESCRIPTION,
    ) {
      cachedMetadata = null;
      runGh([
        'label',
        'create',
        name,
        '--repo',
        repo,
        '--color',
        color,
        '--description',
        description,
        '--force',
      ]);
    },

    listOpenIssues(label = AUTO_FAILURE_LABEL) {
      const raw = runGh([
        'api',
        `repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`,
      ]);
      const items = raw.length > 0 ? JSON.parse(raw) : [];
      return items
        .filter((item) => !item.pull_request)
        .map((item) => ({
          number: item.number,
          title: item.title,
          body: item.body ?? '',
          updatedAt: item.updated_at,
          url: item.html_url,
          labels: item.labels ?? [],
        }));
    },

    listClosedIssues(label = AUTO_FAILURE_LABEL) {
      const closed = [];
      for (let page = 1; page <= CLOSED_ISSUE_PAGES; page += 1) {
        const raw = runGh([
          'api',
          `repos/${repo}/issues?state=closed&labels=${encodeURIComponent(label)}&sort=updated&direction=desc&per_page=100&page=${page}`,
        ]);
        const items = raw.length > 0 ? JSON.parse(raw) : [];
        for (const item of items) {
          if (item.pull_request) continue;
          closed.push({ number: item.number, body: item.body ?? '', closedAt: item.closed_at });
        }
        if (items.length < 100) break;
      }
      return closed;
    },

    createIssue({
      title,
      body,
      labels = [AUTO_FAILURE_LABEL],
      type = DEFAULT_AUTO_FAILURE_ISSUE_TYPE,
      priority = DEFAULT_AUTO_FAILURE_PRIORITY,
    }) {
      const metadata = loadIssueMetadata();
      const createInput = buildCreateIssueInput({
        input: { repo, title, type, priority, labels },
        metadata,
        bodyText: body,
      });
      const result = runGraphql(
        `mutation($input: CreateIssueInput!) {
          createIssue(input: $input) {
            issue { number url }
          }
        }`,
        { input: createInput },
      );
      return {
        number: result?.createIssue?.issue?.number ?? null,
        url: result?.createIssue?.issue?.url ?? null,
        type,
        priority,
      };
    },

    updateIssue(number, { body, title } = {}) {
      const args = ['issue', 'edit', String(number), '--repo', repo];
      if (typeof title === 'string' && title.length > 0) args.push('--title', title);
      if (typeof body === 'string') args.push('--body', body);
      runGh(args);
    },

    closeIssue(number, comment) {
      const args = ['issue', 'close', String(number), '--repo', repo];
      if (typeof comment === 'string' && comment.length > 0) args.push('--comment', comment);
      runGh(args);
    },
  };
}

export function syncFailureIssues({
  summary,
  rawData = null,
  nowMs = Date.now(),
  repo = DEFAULT_REPO,
  maxOpenIssues = DEFAULT_MAX_OPEN_ISSUES,
  closeAfterDays = DEFAULT_CLOSE_AFTER_DAYS,
  thresholds = {},
  dryRun = false,
  client = null,
  evidenceCommand = 'node scripts/ops/verify/self-use-scorecard.mjs --json',
}) {
  const issueClient = client ?? createGhIssueClient(repo);
  const safeMaxOpen = Math.max(0, Number(maxOpenIssues) || 0);
  const safeCloseDays = Math.max(1, Number(closeAfterDays) || DEFAULT_CLOSE_AFTER_DAYS);
  const closeThresholdMs = safeCloseDays * MS_PER_DAY;

  const diagnostics = { skippedExternalBilling: 0 };
  const causes = extractFailureCauses({ summary, rawData, nowMs, thresholds, diagnostics });
  const activeByFingerprint = new Map(causes.map((cause) => [cause.fingerprint, cause]));

  if (!dryRun) {
    issueClient.ensureLabel(
      AUTO_FAILURE_LABEL,
      AUTO_FAILURE_LABEL_COLOR,
      AUTO_FAILURE_LABEL_DESCRIPTION,
    );
  }

  const openIssues = issueClient.listOpenIssues(AUTO_FAILURE_LABEL) ?? [];
  const openByFingerprint = new Map();
  const unmarkedOpenIssues = [];

  for (const issue of openIssues) {
    const marker = parseAutoFailureMarker(issue?.body);
    if (!marker) {
      unmarkedOpenIssues.push(issue);
      continue;
    }
    if (!openByFingerprint.has(marker.fingerprint)) {
      openByFingerprint.set(marker.fingerprint, { issue, marker });
    }
  }

  const closed = [];
  const keptOpen = [];
  const updated = [];
  const created = [];
  const capped = [];
  const suppressed = [];
  const closedIndex = indexClosedIssues(issueClient.listClosedIssues(AUTO_FAILURE_LABEL));

  for (const [fingerprint, record] of openByFingerprint.entries()) {
    if (activeByFingerprint.has(fingerprint)) continue;
    const lastSeenMs = record.marker.lastSeenMs ?? parseTimestampMs(record.issue?.updatedAt);
    const ageMs = lastSeenMs !== null ? nowMs - lastSeenMs : 0;

    if (parseIssueKind(record.issue?.body) === 'slo_breach') {
      const comment = `Auto-closing: SLO breach \`${fingerprint}\` is no longer current; the metric has recovered.`;
      if (!dryRun) issueClient.closeIssue(record.issue.number, comment);
      closed.push({
        number: record.issue.number,
        fingerprint,
        ageDays: Number((Math.max(0, ageMs) / MS_PER_DAY).toFixed(2)),
        recovered: true,
        dryRun,
      });
    } else if (lastSeenMs !== null && ageMs >= closeThresholdMs) {
      const ageDays = Number((ageMs / MS_PER_DAY).toFixed(2));
      const comment = `Auto-closing: failure fingerprint \`${fingerprint}\` has remained below threshold for ${Math.floor(ageMs / MS_PER_DAY)} days (closeAfterDays=${safeCloseDays}).`;
      if (!dryRun) issueClient.closeIssue(record.issue.number, comment);
      closed.push({ number: record.issue.number, fingerprint, ageDays, dryRun });
    } else {
      keptOpen.push({
        number: record.issue.number,
        fingerprint,
        ageDays: lastSeenMs !== null ? Number((Math.max(0, ageMs) / MS_PER_DAY).toFixed(2)) : null,
      });
    }
  }

  for (const cause of causes) {
    const existing = openByFingerprint.get(cause.fingerprint);
    if (!existing) continue;
    const prevCount = parsePreviousCount(existing.issue?.body);
    const prevLastSeenMs =
      existing.marker.lastSeenMs ?? parseTimestampMs(existing.issue?.updatedAt);
    const nextCount = computeNextCumulativeCount(cause, prevCount, prevLastSeenMs);
    const nextImpact = computeCauseImpact(cause.kind, nextCount, { unnamed: cause.unnamed });
    const nextLastSeenMs = Math.max(prevLastSeenMs ?? 0, cause.lastSeenMs ?? nowMs);
    const lastSeenIso = new Date(nextLastSeenMs).toISOString();
    const body = renderIssueBody(cause, {
      count: nextCount,
      impact: nextImpact,
      lastSeenIso,
      evidenceCommand,
    });
    if (!dryRun) issueClient.updateIssue(existing.issue.number, { body });
    updated.push({
      number: existing.issue.number,
      fingerprint: cause.fingerprint,
      kind: cause.kind,
      count: nextCount,
      impact: nextImpact,
      lastSeen: lastSeenIso,
      dryRun,
    });
  }

  const currentOpenCount = unmarkedOpenIssues.length + keptOpen.length + updated.length;
  const availableSlots = Math.max(0, safeMaxOpen - currentOpenCount);

  for (const cause of causes) {
    if (openByFingerprint.has(cause.fingerprint)) continue;
    const filing = decideFiling(cause.fingerprint, cause.lastSeenMs ?? nowMs, closedIndex);
    if (filing.action === 'suppress') {
      suppressed.push({
        fingerprint: cause.fingerprint,
        kind: cause.kind,
        closedIssue: filing.closedIssue,
        closedAt: new Date(filing.closedAtMs).toISOString(),
        lastSeen: new Date(cause.lastSeenMs ?? nowMs).toISOString(),
      });
      continue;
    }
    if (created.length < availableSlots) {
      const lastSeenIso = new Date(cause.lastSeenMs ?? nowMs).toISOString();
      const title = renderIssueTitle(cause, { regressionOf: filing.regressionOf });
      const body = renderIssueBody(cause, {
        count: cause.count,
        impact: cause.impact,
        lastSeenIso,
        evidenceCommand,
        regressionOf: filing.regressionOf,
      });
      const type = DEFAULT_AUTO_FAILURE_ISSUE_TYPE;
      const priority = deriveFailurePriority(cause);
      const createdRes = dryRun
        ? { number: null, url: null, type, priority }
        : issueClient.createIssue({ title, body, labels: [AUTO_FAILURE_LABEL], type, priority });
      created.push({
        number: createdRes?.number ?? null,
        url: createdRes?.url ?? null,
        type,
        priority,
        fingerprint: cause.fingerprint,
        kind: cause.kind,
        count: cause.count,
        impact: cause.impact,
        regressionOf: filing.regressionOf ?? null,
        title,
        lastSeen: lastSeenIso,
        dryRun,
      });
    } else {
      capped.push({
        fingerprint: cause.fingerprint,
        kind: cause.kind,
        count: cause.count,
        impact: cause.impact,
        summary: cause.summary,
      });
    }
  }

  return {
    repo,
    dryRun,
    maxOpenIssues: safeMaxOpen,
    closeAfterDays: safeCloseDays,
    totalCauses: causes.length,
    openBefore: openIssues.length,
    openAfter: currentOpenCount + created.length,
    created,
    updated,
    closed,
    keptOpen,
    capped,
    cappedCount: capped.length,
    suppressed,
    skippedExternalBilling: diagnostics.skippedExternalBilling,
  };
}

export function syncSoakFailureIssues({
  report,
  nowMs = Date.now(),
  repo = DEFAULT_REPO,
  maxOpenIssues = DEFAULT_MAX_OPEN_ISSUES,
  closeAfterDays = DEFAULT_CLOSE_AFTER_DAYS,
  dryRun = false,
  client = null,
  evidenceCommand = null,
} = {}) {
  const effectiveNow = parseTimestampMs(report?.finishedAt ?? report?.startedAt) ?? nowMs;
  const cmd =
    evidenceCommand ??
    `node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed ${report?.seed ?? 1} --max-steps ${report?.stepsCompleted ?? 1}`;
  const summary = {
    window: {
      since: report?.startedAt ?? new Date(effectiveNow).toISOString(),
      until: report?.finishedAt ?? new Date(effectiveNow).toISOString(),
    },
    target: report?.mode ?? 'verify-stack',
    topFailures: [],
    productionSlos: { ok: true, breaches: [] },
    agentSoak: {
      runsRecorded: 1,
      recent: [
        {
          at: report?.startedAt ?? new Date(effectiveNow).toISOString(),
          verdict: report?.verdict ?? 'pass',
          findings: Array.isArray(report?.findings) ? report.findings : [],
        },
      ],
    },
  };
  return syncFailureIssues({
    summary,
    nowMs: effectiveNow,
    repo,
    maxOpenIssues,
    closeAfterDays,
    dryRun,
    client,
    evidenceCommand: cmd,
  });
}

export function formatFailureIntakeLines(result) {
  if (!result) return [];
  const modeTag = result.dryRun ? ' (dry-run)' : '';
  const skippedSuffix =
    result.skippedExternalBilling > 0 ? ` skippedBilling=${result.skippedExternalBilling}` : '';
  const lines = [
    `10 failure intake:${modeTag}`,
    `   repo=${result.repo} open=${result.openBefore}->${result.openAfter}/${result.maxOpenIssues} causes=${result.totalCauses} created=${result.created.length} updated=${result.updated.length} closed=${result.closed.length} capped=${result.cappedCount} suppressed=${result.suppressed?.length ?? 0}${skippedSuffix}`,
  ];
  if (result.cappedCount > 0) {
    const cappedSummary = result.capped
      .map((item) => `${item.fingerprint}(impact=${item.impact})`)
      .join(', ');
    lines.push(`   capped causes (${result.cappedCount}): ${cappedSummary}`);
  }
  return lines;
}
