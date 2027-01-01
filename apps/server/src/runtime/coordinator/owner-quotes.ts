import { parseAttachmentTokenLines, type TaskSegment } from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';

/** `scopeQuotes` of a tool call: the owner's words that are about this task. */
export function parseScopeQuotes(args: Readonly<Record<string, unknown>>): string[] | undefined {
  const raw = args.scopeQuotes;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(
      400,
      'scopeQuotes must be a non-empty array of verbatim substrings from the owner message(s)',
    );
  }
  return raw.map((item) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new HttpError(
        400,
        'scopeQuotes entries must be non-empty verbatim substrings from the owner message(s)',
      );
    }
    return item.trim();
  });
}

function coversAllNonAttachmentLines(segText: string, quotes: readonly string[]): boolean {
  const attachmentLines = new Set(parseAttachmentTokenLines(segText).map((ref) => ref.line.trim()));
  const nonAttachmentLines = segText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !attachmentLines.has(line));
  if (nonAttachmentLines.length === 0) return true;
  const quotedText = quotes.join('\n');
  return nonAttachmentLines.every((line) => quotedText.includes(line));
}

/** The owner's segments cut down to `quotes`, in the order they were said. */
export function scopeOwnerSegments(
  segments: readonly TaskSegment[],
  quotes: readonly string[],
): TaskSegment[] {
  const owned = segments.filter((seg) => seg.author === 'owner');
  const bySegment = new Map<TaskSegment, string[]>();
  for (const quote of quotes) {
    const matched = owned.find((seg) => seg.text.includes(quote));
    if (matched === undefined) {
      throw new HttpError(
        400,
        `scopeQuotes entry "${quote.slice(0, 60)}" must be copied verbatim (exact substring) from the current owner message(s)`,
      );
    }
    const bucket = bySegment.get(matched) ?? [];
    if (!bucket.includes(quote)) bucket.push(quote);
    bySegment.set(matched, bucket);
  }
  return owned.flatMap((seg) => {
    const bucket = bySegment.get(seg);
    if (bucket === undefined) return [];
    const lines = [...bucket].sort((a, b) => seg.text.indexOf(a) - seg.text.indexOf(b));
    const quotesAnAttachment = lines.some((quote) => parseAttachmentTokenLines(quote).length > 0);
    const inherited =
      !quotesAnAttachment && coversAllNonAttachmentLines(seg.text, lines)
        ? parseAttachmentTokenLines(seg.text).map((ref) => ref.line.trim())
        : [];
    for (const token of inherited) {
      if (!lines.some((line) => line.includes(token))) lines.push(token);
    }
    return [
      {
        ...seg,
        text: lines.join('\n'),
        source: seg.source.kind === 'chat' ? { ...seg.source, span: 'quote' as const } : seg.source,
      },
    ];
  });
}
