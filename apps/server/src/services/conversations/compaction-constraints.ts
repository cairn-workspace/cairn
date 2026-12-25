const NARRATIVE_MAX_ITEMS = 20;
const NARRATIVE_MAX_CHARS = 320;
const DECISIONS_MAX_ITEMS = 12;
const DECISIONS_MAX_CHARS = 240;

const CONSTRAINT_LINE_RE =
  /:\d{2,5}\b|\bport\s+\d+\b|https?:\/\/\S+|\b\d{4}-\d{2}-\d{2}\b|\d{1,2}月\d{1,2}日|(?:^|[\s"'`(（])(?:\.{0,2}\/[A-Za-z0-9._-]+|[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+)|\b(?:apps|packages|scripts|docs|src|memory)\/[A-Za-z0-9._/-]+|\b(?:must|never|do\s+not|don't|forbid(?:den)?|ban(?:ned)?|rollback|revert|deadline|due|owner|port|freeze|cutoff|switched\s+to|replaced|migrated\s+to|approval|approver|canary|limit|cap|max|min|keep|stay|only|require[sd]?|mandatory|prohibit(?:ed)?|ttl|timeout|window|rate|quota|threshold)\b|必须|严禁|禁止|不要|不得|回滚|端口|截止|负责|路径|切回|切换到|改用|统一采用|迁移到|审批|冻结|上限|下限|仅限|保留|锁定|收紧|设为|调整为|保持/i;

export function clipSummaryText(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`;
}

function dedupeKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isConstraintLine(line: string): boolean {
  return CONSTRAINT_LINE_RE.test(line);
}

function appendUnique(
  target: string[],
  seen: Set<string>,
  line: string,
  maxItems: number,
  maxChars: number,
): void {
  if (target.length >= maxItems) return;
  const clipped = clipSummaryText(line, maxChars);
  if (clipped === '') return;
  const key = dedupeKey(clipped);
  if (seen.has(key)) return;
  seen.add(key);
  target.push(clipped);
}

export function selectDeterministicSummaryLines(input: {
  userLines: readonly string[];
  assistantLines: readonly string[];
}): {
  narrative: Array<{ label: string; text: string }>;
  decisions: string[];
} {
  const narrativeLines: string[] = [];
  const narrativeSeen = new Set<string>();

  const opening = input.userLines[0];
  if (opening !== undefined) {
    appendUnique(narrativeLines, narrativeSeen, opening, NARRATIVE_MAX_ITEMS, NARRATIVE_MAX_CHARS);
  }
  for (const line of input.userLines) {
    if (isConstraintLine(line)) {
      appendUnique(narrativeLines, narrativeSeen, line, NARRATIVE_MAX_ITEMS, NARRATIVE_MAX_CHARS);
    }
  }
  for (const line of input.assistantLines) {
    if (isConstraintLine(line)) {
      appendUnique(narrativeLines, narrativeSeen, line, NARRATIVE_MAX_ITEMS, NARRATIVE_MAX_CHARS);
    }
  }
  for (const line of input.userLines.slice(-2)) {
    appendUnique(narrativeLines, narrativeSeen, line, NARRATIVE_MAX_ITEMS, NARRATIVE_MAX_CHARS);
  }

  const decisions: string[] = [];
  const decisionSeen = new Set<string>();
  for (const line of input.assistantLines) {
    if (isConstraintLine(line)) {
      appendUnique(decisions, decisionSeen, line, DECISIONS_MAX_ITEMS, DECISIONS_MAX_CHARS);
    }
  }
  for (const line of input.assistantLines.slice(-4)) {
    appendUnique(decisions, decisionSeen, line, DECISIONS_MAX_ITEMS, DECISIONS_MAX_CHARS);
  }

  return {
    narrative: narrativeLines.map((text, index) => ({
      label: `要点 ${index + 1}`,
      text,
    })),
    decisions,
  };
}
