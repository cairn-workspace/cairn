/**
 * Inline catalog tag parser for Cairn's marked-based markdown pipeline.
 *
 * Recognizes two shapes in `marked` inline token streams:
 * - self-closing `<Icon ... />` (or single-token `<Badge ...>text</Badge>`)
 * - pair form `<Badge ...>text</Badge>` across adjacent `html` / `text` / `html` tokens
 *
 * Only `GENUI_INLINE_TAGS` (`Icon`, `Badge`) with literal props and plain-text
 * children are rewritten to `'genui-inline'` `DocSegment`s. Unclosed streaming
 * tags, `{expr}` props, nested tags, and non-allowlisted tags are left untouched.
 */
import type { Token } from 'marked';
import type { DocSegment } from '../fixtures/records.js';
import { GENUI_INLINE_TAGS } from './inline-tags.js';
import { cleanJsxText } from './jsx-text.js';

const TAG_NAME_RE = /[a-zA-Z][\w.:-]*/y;
const ATTR_NAME_RE = /[a-zA-Z_$][\w$-]*(?::[a-zA-Z_$][\w$-]*)?/y;
const WHITESPACE_RE = /\s*/y;

function createEntityLookup(entries: Record<string, string>): Readonly<Record<string, string>> {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = createEntityLookup({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  rarr: '\u2192',
  larr: '\u2190',
  copy: '\u00a9',
  times: '\u00d7',
});

interface ScannedOpenTag {
  tag: string;
  props: Record<string, unknown>;
  selfClosing: boolean;
  end: number;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:(amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|rarr|larr|copy|times)|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, named: string | undefined, dec: string | undefined, hex: string | undefined) => {
      if (named !== undefined) {
        return Object.hasOwn(NAMED_ENTITIES, named) ? (NAMED_ENTITIES[named] ?? match) : match;
      }
      const codePoint =
        dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? '', 16);
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
      return String.fromCodePoint(codePoint);
    },
  );
}

function scanOpenTag(trimmed: string): ScannedOpenTag | undefined {
  if (trimmed[0] !== '<') return undefined;
  TAG_NAME_RE.lastIndex = 1;
  const tag = TAG_NAME_RE.exec(trimmed)?.[0];
  if (!tag || !GENUI_INLINE_TAGS.has(tag)) return undefined;

  let i = 1 + tag.length;
  const props: Record<string, unknown> = {};
  let needSpace = true;

  while (i < trimmed.length) {
    WHITESPACE_RE.lastIndex = i;
    const ws = WHITESPACE_RE.exec(trimmed)?.[0] ?? '';
    const hadSpace = ws.length > 0;
    i += ws.length;

    if (trimmed[i] === '/' && trimmed[i + 1] === '>') {
      return { tag, props, selfClosing: true, end: i + 2 };
    }
    if (trimmed[i] === '>') {
      return { tag, props, selfClosing: false, end: i + 1 };
    }
    if (needSpace && !hadSpace) return undefined;

    ATTR_NAME_RE.lastIndex = i;
    const attr = ATTR_NAME_RE.exec(trimmed)?.[0];
    if (!attr) return undefined;
    i += attr.length;

    const attrEnd = i;
    WHITESPACE_RE.lastIndex = attrEnd;
    const afterAttr = attrEnd + (WHITESPACE_RE.exec(trimmed)?.[0] ?? '').length;

    if (trimmed[afterAttr] !== '=') {
      props[attr] = true;
      needSpace = true;
      continue;
    }
    i = afterAttr + 1;

    WHITESPACE_RE.lastIndex = i;
    i += (WHITESPACE_RE.exec(trimmed)?.[0] ?? '').length;

    const quote = trimmed[i];
    if (quote !== '"' && quote !== "'") return undefined;
    const close = trimmed.indexOf(quote, i + 1);
    if (close === -1) return undefined;

    props[attr] = decodeHtmlEntities(trimmed.slice(i + 1, close));
    i = close + 1;
    needSpace = false;
  }

  return undefined;
}

function parseCloseTag(source: string): string | undefined {
  const match = source.trim().match(/^<\/([a-zA-Z][\w-]*)\s*>$/);
  return match?.[1];
}

export function parseGenuiInlineTag(
  source: string,
): { tag: string; props: Record<string, unknown>; text?: string } | undefined {
  const trimmed = source.trim();
  const open = scanOpenTag(trimmed);
  if (!open) return undefined;
  if (open.selfClosing) {
    return open.end === trimmed.length ? { tag: open.tag, props: open.props } : undefined;
  }
  const closeStart = trimmed.indexOf('<', open.end);
  if (closeStart === -1) return undefined;
  const rawBody = trimmed.slice(open.end, closeStart);
  if (/[>{}]/.test(rawBody)) return undefined;
  if (parseCloseTag(trimmed.slice(closeStart)) !== open.tag) return undefined;
  const text = cleanJsxText(decodeHtmlEntities(rawBody));
  if (text === undefined) return { tag: open.tag, props: open.props };
  return { tag: open.tag, props: open.props, text };
}

function parseOpenTag(source: string): { tag: string; props: Record<string, unknown> } | undefined {
  const trimmed = source.trim();
  const open = scanOpenTag(trimmed);
  if (!open || open.selfClosing || open.end !== trimmed.length) return undefined;
  return { tag: open.tag, props: open.props };
}

export function matchGenuiInlineTokens(
  tokens: readonly Token[],
  index: number,
): { segment: DocSegment; consumed: number } | undefined {
  const token = tokens[index];
  if (token?.type !== 'html') return undefined;

  const selfOrComplete = parseGenuiInlineTag(token.raw);
  if (selfOrComplete) {
    return {
      segment: {
        text: selfOrComplete.text ?? '',
        style: 'genui-inline',
        genuiTag: selfOrComplete.tag,
        genuiProps: selfOrComplete.props,
        ...(selfOrComplete.text !== undefined ? { genuiText: selfOrComplete.text } : {}),
      },
      consumed: 1,
    };
  }

  const open = parseOpenTag(token.raw);
  if (!open) return undefined;

  for (let j = index + 1; j < tokens.length; j++) {
    const sibling = tokens[j];
    if (!sibling) break;
    if (sibling.type === 'html') {
      if (parseCloseTag(sibling.raw) === open.tag) {
        const inner = tokens.slice(index + 1, j);
        if (
          inner.length > 0 &&
          inner.every(
            (part) =>
              part.type === 'text' &&
              (!('tokens' in part) || !Array.isArray(part.tokens) || part.tokens.length === 0),
          )
        ) {
          const text = inner
            .map((part) => ('text' in part && typeof part.text === 'string' ? part.text : part.raw))
            .join('');
          return {
            segment: {
              text,
              style: 'genui-inline',
              genuiTag: open.tag,
              genuiProps: open.props,
              genuiText: text,
            },
            consumed: j - index + 1,
          };
        }
      }
      break;
    }
    if (sibling.type !== 'text') break;
  }

  return undefined;
}
