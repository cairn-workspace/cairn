export type MentionKind = "project" | "skill" | "machine";

export interface Mention {
  kind: MentionKind | "agent";
  id: string;
  label: string;
}

export type MentionPiece = { text: string } | { mention: Mention };

const TOKEN = /\[((?:\\.|[^\]\\\n])+)\]\((agent|skill|project|machine):([A-Za-z0-9_-]+)\)/g;

export function mentionToken(mention: Mention): string {
  return `[${mention.label.replace(/[\\\]]/g, "\\$&")}](${mention.kind}:${mention.id})`;
}

export function mentionPieces(text: string): MentionPiece[] {
  const pieces: MentionPiece[] = [];
  let at = 0;
  for (const match of text.matchAll(TOKEN)) {
    if (match.index > at) pieces.push({ text: text.slice(at, match.index) });
    pieces.push({
      mention: { kind: match[2] as Mention["kind"], id: match[3]!, label: match[1]!.replace(/\\(.)/g, "$1") },
    });
    at = match.index + match[0].length;
  }
  if (at < text.length) pieces.push({ text: text.slice(at) });
  return pieces;
}

export function mentionsAsText(text: string): string {
  return mentionPieces(text)
    .map((piece) => ("text" in piece ? piece.text : `@${piece.mention.label}`))
    .join("");
}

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
