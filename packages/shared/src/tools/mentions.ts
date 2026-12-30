export const MENTION_KINDS = [
  'project',
  'skill',
  'machine',
  'model',
  'app',
  'todo',
  'agent',
  'attachment',
] as const;
export type MentionKind = (typeof MENTION_KINDS)[number];

export interface Mention {
  kind: MentionKind;
  id: string;
  label: string;
}

export type MentionPiece = { text: string } | { mention: Mention };

const TOKEN = new RegExp(
  `(?<!!)\\[((?:\\\\.|[^\\]\\\\\\n])+)\\]\\((${MENTION_KINDS.join('|')}):([^()\\s]+)\\)`,
  'g',
);

const encodeId = (id: string) =>
  id.replace(/[%()\s]/g, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
const decodeId = (id: string) =>
  id.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

export function mentionToken(mention: Mention): string {
  return `[${mention.label.replace(/[\\\]]/g, '\\$&')}](${mention.kind}:${encodeId(mention.id)})`;
}

export function parseMentionLink(url: string, label: string): Mention | null {
  const colon = url.indexOf(':');
  if (colon <= 0) return null;
  const kind = url.slice(0, colon);
  if (!(MENTION_KINDS as readonly string[]).includes(kind)) return null;
  const rawId = url.slice(colon + 1);
  if (!rawId || /[\s()]/.test(rawId)) return null;
  return {
    kind: kind as MentionKind,
    id: decodeId(rawId),
    label,
  };
}

export function mentionPieces(text: string): MentionPiece[] {
  const pieces: MentionPiece[] = [];
  let at = 0;
  for (const match of text.matchAll(TOKEN)) {
    const [whole, label = '', kind, id = ''] = match;
    if (match.index > at) pieces.push({ text: text.slice(at, match.index) });
    pieces.push({
      mention: {
        kind: kind as MentionKind,
        id: decodeId(id),
        label: label.replace(/\\(.)/g, '$1'),
      },
    });
    at = match.index + whole.length;
  }
  if (at < text.length) pieces.push({ text: text.slice(at) });
  return pieces;
}

export function mentionsIn(text: string, kind: MentionKind): Mention[] {
  const found = new Map<string, Mention>();
  for (const piece of mentionPieces(text)) {
    if ('mention' in piece && piece.mention.kind === kind)
      found.set(piece.mention.id, piece.mention);
  }
  return [...found.values()];
}

export function mentionsAsText(text: string): string {
  return mentionPieces(text)
    .map((piece) =>
      'text' in piece
        ? piece.text
        : piece.mention.kind === 'attachment'
          ? piece.mention.label
          : `@${piece.mention.label}`,
    )
    .join('');
}
