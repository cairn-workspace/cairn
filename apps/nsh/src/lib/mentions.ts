import { MENTION_KINDS, type Mention, type MentionKind } from "../../../../packages/shared/src/tools/mentions";
export { MENTION_KINDS, type Mention, type MentionKind, mentionPieces, mentionsAsText, mentionToken, parseMentionLink } from "../../../../packages/shared/src/tools/mentions";

export interface Suggestion {
  id: string;
  group: string;
  label: string;
  detail?: string;
  keywords?: readonly string[];
  blocked?: string;
}

const rank = (row: Suggestion, query: string): number => {
  const label = row.label.toLowerCase();
  if (label.startsWith(query)) return 0;
  if (label.split(/[\s\-_./]+/).some((word) => word.startsWith(query))) return 1;
  if (label.includes(query)) return 2;
  return row.keywords?.some((word) => word.toLowerCase().startsWith(query)) ? 3 : -1;
};

export function matchSuggestions<T extends Suggestion>(rows: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  const groups = [...new Set(rows.map((row) => row.group))];
  return rows
    .map((row, at) => ({ row, at, rank: rank(row, q), group: groups.indexOf(row.group) }))
    .filter((hit) => hit.rank >= 0)
    .sort((a, b) => a.group - b.group || a.rank - b.rank || a.at - b.at)
    .map((hit) => hit.row);
}

export function stepSuggestion(rows: readonly Suggestion[], from: number, by: 1 | -1): number {
  for (let step = 1; step <= rows.length; step += 1) {
    const at = (((from + by * step) % rows.length) + rows.length) % rows.length;
    if (!rows[at]!.blocked) return at;
  }
  return -1;
}

export function startsMention(before: string): boolean {
  return !/[A-Za-z0-9._%+-]$/.test(before);
}

const isMentionKind = (value: unknown): value is MentionKind =>
  typeof value === "string" && (MENTION_KINDS as readonly string[]).includes(value);

export function mentionFromAttrs(attrs: Record<string, unknown>): Mention {
  return {
    kind: isMentionKind(attrs.kind) ? attrs.kind : "skill",
    id: typeof attrs.id === "string" ? attrs.id : "",
    label: typeof attrs.label === "string" ? attrs.label : "",
  };
}
