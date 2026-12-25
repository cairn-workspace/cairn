export const STALE_MEMORY_MARKER_RE =
  /\[(?:deprecated|stale|superseded|obsolete|已废弃|已过时|不再使用)\]|【(?:deprecated|stale|superseded|obsolete|已废弃|已过时|不再使用)】|(?:已废弃|已过时|不再使用)/i;

const BRACKETED_STALE_TAG_RE =
  /\[(?:deprecated|stale|superseded|obsolete|已废弃|已过时|不再使用)\]|【(?:deprecated|stale|superseded|obsolete|已废弃|已过时|不再使用)】/i;

const UNBRACKETED_CN_STALE_RE = /(?:已废弃|已过时|不再使用)/;

const ACTIVE_SUPERSESSION_CLAUSE_RE =
  /(?:统一采用|统一使用|统一用|目前采用|目前使用|当前采用|当前使用|现采用|现使用|现在使用|改为|改用|换用|切换到|切换至|切换为|已切换(?:到|至|为)|迁移到|迁移至|已迁移(?:到|至)|替换为|已替换为|升级到|升级为|已升级(?:到|为)|新方案|优先使用|必须使用|默认使用|采用\s*[A-Za-z0-9_./-]+)/;

export const STRIKETHROUGH_BULLET_RE = /^\s*[-*]\s*~~.+~~/;

export function isStaleMemoryLine(line: string): boolean {
  if (STRIKETHROUGH_BULLET_RE.test(line)) return true;
  if (BRACKETED_STALE_TAG_RE.test(line)) return true;
  if (!UNBRACKETED_CN_STALE_RE.test(line)) return false;
  return !ACTIVE_SUPERSESSION_CLAUSE_RE.test(line);
}
