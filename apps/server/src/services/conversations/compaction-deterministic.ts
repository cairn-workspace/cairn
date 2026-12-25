import type { CompactionSummaryNarrativeItem } from '@cairn/shared';

const MAX_DETERMINISTIC_NARRATIVE_ITEMS = 30;
const MAX_DETERMINISTIC_ITEM_CHARS = 400;
const RECENT_TURNS_TO_KEEP = 2;

const CONSTRAINT_LINE_RE =
  /(?::\d{2,5}\b|\bport\s*[:=]?\s*\d{2,5}\b|端口|https?:\/\/|\b[A-Z][A-Z0-9_]{2,}=|严禁|禁止|不得|不可|切勿|务必|必须|只能|仅限|不能|不要|别动|禁动|\b(?:never|must\s+not|do\s+not|don't|forbid|forbidden|ban|banned|disallow|required|must)\b|负责人|归属|\b(?:owner|assignee)\b|@[A-Za-z0-9_.-]+|(?:apps|packages|scripts|docs|infra|eval|src)\/[A-Za-z0-9_./-]+|\/(?:tmp|home|etc|var|opt)\/[A-Za-z0-9_./-]+|\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|json|md|rs|sh|yaml|yml|toml|sql)\b|\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b|截止|\b(?:deadline|due)\b|前完成|回滚|\b(?:rollback|revert)\b|\b(?:git|docker|kubectl|systemctl|pnpm|npm|curl|ssh)\s+\S|`[^`]+`|统一采用|统一使用|改用|改为|替换为|迁移到|已废弃|不再使用)/i;

function normalizeForDedupe(line: string): string {
  return line.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isConstraintBearingLine(line: string): boolean {
  return CONSTRAINT_LINE_RE.test(line);
}

export function buildDeterministicNarrative(
  userLines: readonly string[],
  clip: (text: string, max: number) => string,
): CompactionSummaryNarrativeItem[] {
  const deduped: Array<{ index: number; text: string; isConstraint: boolean }> = [];
  const seen = new Set<string>();

  for (let index = 0; index < userLines.length; index += 1) {
    const raw = userLines[index] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const key = normalizeForDedupe(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      index,
      text: clip(trimmed, MAX_DETERMINISTIC_ITEM_CHARS),
      isConstraint: isConstraintBearingLine(trimmed),
    });
  }

  const opening = deduped[0];
  if (opening === undefined) return [];
  const recentStart = Math.max(1, deduped.length - RECENT_TURNS_TO_KEEP);
  const recentSet = new Set(deduped.slice(recentStart).map((entry) => entry.index));
  const constraints = deduped.filter(
    (entry) => entry.index !== opening.index && !recentSet.has(entry.index) && entry.isConstraint,
  );
  const recent = deduped.slice(recentStart);

  const selectedIndices = new Set<number>([opening.index]);
  for (const entry of recent) {
    selectedIndices.add(entry.index);
  }

  const remainingBudget = Math.max(0, MAX_DETERMINISTIC_NARRATIVE_ITEMS - selectedIndices.size);
  const keptConstraints =
    constraints.length > remainingBudget
      ? constraints.slice(constraints.length - remainingBudget)
      : constraints;
  for (const entry of keptConstraints) {
    selectedIndices.add(entry.index);
  }

  const selected = deduped
    .filter((entry) => selectedIndices.has(entry.index))
    .slice(0, MAX_DETERMINISTIC_NARRATIVE_ITEMS);

  return selected.map((entry, idx) => ({
    label: `要点 ${idx + 1}`,
    text: entry.text,
  }));
}
