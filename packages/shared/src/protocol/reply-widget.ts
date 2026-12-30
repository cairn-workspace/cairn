export interface ReplyWidget {
  title: string;
  html: string;
  closed: boolean;
}

const WIDGET_FENCE =
  /^(`{3,}|~{3,})widget(?:[^\S\n]+([^\n]*?))?[^\S\n]*\n([\s\S]*?)(?:\n\1[`~]*[^\S\n]*(?=\n|$)|$(?![\s\S]))/gm;

export function splitReplyWidgets(markdown: string): ({ text: string } | ReplyWidget)[] {
  const pieces: ({ text: string } | ReplyWidget)[] = [];
  let from = 0;
  for (const match of markdown.matchAll(WIDGET_FENCE)) {
    const [whole, marker = '', title = '', body = ''] = match;
    const closed = whole.trimEnd().endsWith(`\n${marker}`);
    pieces.push(
      { text: markdown.slice(from, match.index) },
      { title: title.trim(), html: body, closed },
    );
    from = match.index + whole.length;
  }
  pieces.push({ text: markdown.slice(from) });
  return pieces.filter((piece) => !('text' in piece) || piece.text !== '');
}

export function widgetsAsTitles(markdown: string): string {
  return splitReplyWidgets(markdown)
    .map((piece) => {
      if ('text' in piece) return piece.text;
      return piece.title === '' ? '' : `[${piece.title}]`;
    })
    .join('');
}
