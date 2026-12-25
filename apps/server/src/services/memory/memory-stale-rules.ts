export const STALE_MEMORY_MARKER_RE =
  /\[(?:deprecated|stale|superseded)\]|(?:已废弃|已过时|不再使用)/i;
export const STRIKETHROUGH_BULLET_RE = /^\s*[-*]\s*~~.+~~/;

const EXPLICIT_STALE_TAG_RE = /\[(?:deprecated|stale|superseded|已废弃|已过时|不再使用)\]/i;
const UNBRACKETED_CN_STALE_RE = /(?:已废弃|已过时|不再使用)/;
const ACTIVE_SUPERSESSION_CLAUSE_RE =
  /(?:统一采用|改用|切换到|切换回|迁移到|升级为|替换为|现用|当前使用|改为|(?<!不再|不|禁止|不要|不得|严禁|勿|停止|停用|避免)使用|switched\s+to|replaced\b.+\bwith|migrated\s+to|moved\b.+\bto|adopted)/i;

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
