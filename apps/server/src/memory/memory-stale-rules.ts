export const STRIKETHROUGH_BULLET_RE = /^\s*[-*]\s*~~.+~~/;

const EXPLICIT_STALE_TAG_RE = /\[(?:deprecated|stale|superseded|已废弃|已过时|不再使用)\]/i;
const UNBRACKETED_CN_STALE_RE = /(?:已废弃|已过时|不再使用)/;
const NON_PROD_DOC_RE =
  /(?:\b(?:sandbox|mock|synthetic|not\s+production|non-production)\b|非当前正式|历史演练|沙箱)/i;
const ARCHIVE_DOC_RE = /(?:\barchived?\b|历史归档)/i;
const NON_AUTHORITATIVE_SOFT_RE =
  /(?:\b(?:deprecated|superseded|obsolete|retired|legacy|temporary)\b|已废弃|已过时|不再使用|临时使用)/i;
const QUERY_NON_PROD_INTENT_RE = /(?:\b(?:sandbox|mock|synthetic|non-production)\b|演练|沙箱)/i;
const QUERY_ARCHIVE_INTENT_RE = /(?:\barchive[ds]?\b|归档|历史)/i;
const QUERY_STALE_INTENT_RE =
  /(?:\b(?:deprecated|superseded|obsolete|retired|legacy|temporary)\b|废弃|过时|历史|临时)/i;
const ACTIVE_SUPERSESSION_CLAUSE_RE =
  /(?:统一采用|改用|切换到|切换回|切到|切回|迁移到|升级为|替换为|回滚[至到]|恢复[至为]|现用|当前使用|改为|(?<!不再|不|禁止|不要|不得|严禁|勿|停止|停用|避免)使用|(?:switched|migrat(?:ed|ing)|mov(?:ed|ing)|rolled\s+back|reverted|updated|returned)\b[^.\n]{0,80}\b(?:to|off)\b|replaced\b.+\bwith|adopted)/i;

/**
 * Classifies whether a memory line represents an obsolete entry to prune or
 * treat as superseded. Explicit bracketed tags and strikethrough bullets are
 * always stale; unbracketed Chinese deprecation markers are stale only when
 * no active adoption/supersession clause is present on the line.
 */
export function isStaleMemoryLine(line: string): boolean {
  if (EXPLICIT_STALE_TAG_RE.test(line) || STRIKETHROUGH_BULLET_RE.test(line)) return true;
  if (!UNBRACKETED_CN_STALE_RE.test(line)) return false;
  return !ACTIVE_SUPERSESSION_CLAUSE_RE.test(line);
}

/**
 * Returns true when a memory document has at least one non-empty, non-heading
 * substantive line and every substantive line is marked stale/superseded.
 */
export function isFullySupersededMemoryDoc(content: string): boolean {
  let substantiveCount = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    substantiveCount += 1;
    if (!isStaleMemoryLine(line)) return false;
  }
  return substantiveCount > 0;
}

/**
 * Soft-demotes archival, sandbox, mock, or explicitly non-production notes
 * unless the query itself asks about historical/archival/sandbox context.
 * Active supersession/migration notes mentioning a retired/legacy system are
 * not penalized.
 */
export function isNonAuthoritativeMemoryDoc(content: string, query?: string): boolean {
  if (NON_PROD_DOC_RE.test(content)) {
    return query === undefined || !QUERY_NON_PROD_INTENT_RE.test(query);
  }
  if (ARCHIVE_DOC_RE.test(content)) {
    return query === undefined || !QUERY_ARCHIVE_INTENT_RE.test(query);
  }
  if (!NON_AUTHORITATIVE_SOFT_RE.test(content)) return false;
  if (query !== undefined && QUERY_STALE_INTENT_RE.test(query)) return false;
  return !ACTIVE_SUPERSESSION_CLAUSE_RE.test(content);
}
