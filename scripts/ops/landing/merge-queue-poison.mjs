const BOT_EJECTION_ACTORS = new Set(['github-merge-queue', 'github-merge-queue[bot]']);
const IGNORED_EJECTION_REASONS = new Set(['merged', 'manual']);
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, 'g');
const LEADING_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/;
const GENERIC_EXIT_RE = /^Process completed with exit code \d+\.?$/i;
const HIGH_SIGNAL_ERROR_RE =
  /(?:\bERR!|\bError:|\bAssertionError\b|^FAIL\s+|\bWRN\b.*leaks found|\bFTL\b|\bleaks found:\s*\d+|\bSecret scan failed)/i;

export function poisonMarker(sha) {
  return `[mq-poison-sha:${String(sha || '').trim()}]`;
}

export function hasPoisonComment(pr, sha) {
  const cleanSha = String(sha || '').trim();
  if (!cleanSha) return false;
  const marker = poisonMarker(cleanSha);
  const raw = Array.isArray(pr?.comments) ? pr.comments : pr?.comments?.nodes || [];
  return raw.some((comment) => String(comment?.body || '').includes(marker));
}

export function detectBotEjectedPoisonSha(pr) {
  const headSha = String(pr?.headRefOid || pr?.commits?.nodes?.[0]?.commit?.oid || '').trim();
  if (!headSha) return null;
  const rawTimeline = Array.isArray(pr?.timelineItems)
    ? pr.timelineItems
    : pr?.timelineItems?.nodes || pr?.timeline || [];
  if (!Array.isArray(rawTimeline) || rawTimeline.length === 0) return null;

  let latestEjection = null;
  let latestForcePushMs = Number.NEGATIVE_INFINITY;

  for (const item of rawTimeline) {
    if (!item || typeof item !== 'object') continue;
    const kind = String(item.__typename || item.event || '');
    const atMs = Date.parse(item.createdAt || item.created_at || '');
    if (kind === 'HeadRefForcePushedEvent' || kind === 'head_ref_force_pushed') {
      if (Number.isFinite(atMs) && atMs > latestForcePushMs) latestForcePushMs = atMs;
      continue;
    }
    if (kind !== 'RemovedFromMergeQueueEvent' && kind !== 'removed_from_merge_queue') continue;
    const actor = String(item.actor?.login || '').toLowerCase();
    if (!BOT_EJECTION_ACTORS.has(actor)) continue;
    const reason = String(item.reason || '').toLowerCase();
    if (reason && IGNORED_EJECTION_REASONS.has(reason)) continue;
    if (!Number.isFinite(atMs)) continue;
    if (!latestEjection || atMs >= latestEjection.atMs) {
      latestEjection = {
        atMs,
        ejectedAt: String(item.createdAt || item.created_at),
        reason: reason || 'failed_checks',
        actor: String(item.actor?.login || 'github-merge-queue'),
      };
    }
  }

  if (!latestEjection) return null;
  if (latestForcePushMs > latestEjection.atMs) return null;

  const headCommittedMs = Date.parse(pr?.commits?.nodes?.[0]?.commit?.committedDate || '');
  if (Number.isFinite(headCommittedMs) && headCommittedMs > latestEjection.atMs) {
    return null;
  }

  return {
    sha: headSha,
    ejectedAt: latestEjection.ejectedAt,
    reason: latestEjection.reason,
    actor: latestEjection.actor,
  };
}

function cleanLogLine(raw) {
  return String(raw || '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(LEADING_TS_RE, '')
    .trim();
}

export function extractFailingErrorLine(logText) {
  const lines = String(logText || '')
    .split(/\r?\n/)
    .map(cleanLogLine)
    .filter(Boolean);
  if (lines.length === 0) return null;

  for (const line of lines) {
    if (!line.startsWith('##[error]')) continue;
    const stripped = line.slice('##[error]'.length).trim();
    if (stripped && !GENERIC_EXIT_RE.test(stripped)) {
      return stripped.slice(0, 240);
    }
  }

  for (const line of lines) {
    if (line.startsWith('##[') || GENERIC_EXIT_RE.test(line)) continue;
    if (HIGH_SIGNAL_ERROR_RE.test(line)) {
      return line.slice(0, 240);
    }
  }

  const exitIdx = lines.findIndex((line) =>
    GENERIC_EXIT_RE.test(line.replace(/^##\[error\]/, '').trim()),
  );
  const searchEnd = exitIdx > 0 ? exitIdx : lines.length;
  for (let i = searchEnd - 1; i >= 0; i -= 1) {
    const candidate = lines[i].replace(/^##\[[a-z]+\]/i, '').trim();
    if (candidate && !GENERIC_EXIT_RE.test(candidate)) {
      return candidate.slice(0, 240);
    }
  }
  return null;
}

export function buildPoisonEjectionComment({
  number,
  sha,
  reason = 'failed_checks',
  failedJob = '',
  errorLine = '',
  runUrl = '',
}) {
  const shortSha = String(sha || '').slice(0, 10);
  const parts = [
    `[mq-feeder] Merge queue ejected PR #${number} at \`${shortSha}\` (\`reason=${reason}\`).`,
    `Recorded poison SHA so identical commits are not re-enqueued until a new commit is pushed.`,
  ];
  if (failedJob) parts.push(`- Failing job: \`${failedJob}\``);
  if (errorLine) parts.push(`- Failing error: \`${errorLine}\``);
  if (runUrl) parts.push(`- Run: ${runUrl}`);
  parts.push(poisonMarker(sha));
  return parts.join('\n');
}
