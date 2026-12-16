import { useEffect, useState } from 'react';
import type { HighlighterCore, ThemeRegistrationRaw } from 'shiki/core';

export interface CodeToken {
  content: string;
  color?: string;
}

const PLAIN = 'var(--code-token-plain)';
const THEME_NAME = 'cairn-code';

const tokenRule = (scope: string[], token: string) => ({
  scope,
  settings: { foreground: `var(--code-token-${token})` },
});

const CODE_THEME: ThemeRegistrationRaw = {
  name: THEME_NAME,
  type: 'light',
  settings: [
    { settings: { foreground: PLAIN, background: 'transparent' } },
    tokenRule(['comment', 'punctuation.definition.comment'], 'comment'),
    tokenRule(['keyword', 'storage.type', 'storage.modifier'], 'keyword'),
    { scope: ['keyword.operator'], settings: { foreground: PLAIN } },
    tokenRule(['string', 'punctuation.definition.string'], 'string'),
    tokenRule(['constant.numeric', 'constant.language', 'constant.character'], 'constant'),
    tokenRule(['entity.name.function', 'support.function'], 'function'),
    tokenRule(['variable.parameter'], 'parameter'),
    tokenRule(['support.type', 'entity.name.type', 'entity.other.inherited-class'], 'type'),
    tokenRule(['punctuation'], 'punctuation'),
  ],
  fg: PLAIN,
  bg: 'transparent',
};

let highlighter: Promise<HighlighterCore> | null = null;

function loadHighlighter(): Promise<HighlighterCore> {
  highlighter ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript')]).then(
    ([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
      createHighlighterCore({
        engine: createJavaScriptRegexEngine(),
        themes: [CODE_THEME],
        langs: [],
      }),
  );
  return highlighter;
}

const CODE_TOKEN_CACHE_MAX_ENTRIES = 128;
const MAX_HIGHLIGHT_CHARS = 25_000;
const MAX_HIGHLIGHT_LINES = 500;
const codeTokenCache = new Map<string, CodeToken[][]>();

function tokenCacheKey(text: string, lang: string): string {
  return `${lang.toLowerCase()}\0${text}`;
}

function readTokenCache(text: string, lang: string): CodeToken[][] | null {
  const key = tokenCacheKey(text, lang);
  const hit = codeTokenCache.get(key);
  if (hit === undefined) return null;
  codeTokenCache.delete(key);
  codeTokenCache.set(key, hit);
  return hit;
}

function writeTokenCache(text: string, lang: string, lines: CodeToken[][]): CodeToken[][] {
  const key = tokenCacheKey(text, lang);
  codeTokenCache.delete(key);
  codeTokenCache.set(key, lines);
  while (codeTokenCache.size > CODE_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = codeTokenCache.keys().next().value;
    if (oldest === undefined) break;
    codeTokenCache.delete(oldest);
  }
  return lines;
}

function exceedsHighlightBudget(text: string): boolean {
  if (text.length > MAX_HIGHLIGHT_CHARS) return true;
  let newlines = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      newlines += 1;
      if (newlines > MAX_HIGHLIGHT_LINES) return true;
    }
  }
  return false;
}

export async function highlightCode(text: string, lang: string): Promise<CodeToken[][] | null> {
  if (exceedsHighlightBudget(text)) return null;
  const cached = readTokenCache(text, lang);
  if (cached !== null) return cached;
  const { bundledLanguages } = await import('shiki/langs');
  const id = lang.toLowerCase();
  if (!Object.hasOwn(bundledLanguages, id)) return null;
  const grammar = bundledLanguages[id as keyof typeof bundledLanguages];
  const core = await loadHighlighter();
  if (!core.getLoadedLanguages().includes(id)) await core.loadLanguage(grammar);
  const lines = core
    .codeToTokens(text, { lang: id, theme: THEME_NAME })
    .tokens.map((line) =>
      line.map((token) =>
        token.color === undefined || token.color === PLAIN
          ? { content: token.content }
          : { content: token.content, color: token.color },
      ),
    );
  return writeTokenCache(text, lang, lines);
}

interface Highlighted {
  text: string;
  lang: string;
  lines: CodeToken[][];
}

function carryOver(previous: Highlighted, text: string): CodeToken[][] {
  const before = previous.text.split('\n');
  let unchanged = true;
  return text.split('\n').map((line, row) => {
    const old = before[row];
    const tokens = previous.lines[row];
    if (!unchanged || old === undefined || tokens === undefined || !line.startsWith(old))
      return line === '' ? [] : [{ content: line }];
    if (line === old) return tokens;
    unchanged = false;
    return [...tokens, { content: line.slice(old.length) }];
  });
}

export function useCodeTokens(text: string, lang: string | undefined): CodeToken[][] | null {
  const cached = lang === undefined ? null : readTokenCache(text, lang);
  const [highlighted, setHighlighted] = useState<Highlighted | null>(() =>
    cached !== null && lang !== undefined ? { text, lang, lines: cached } : null,
  );
  useEffect(() => {
    if (lang === undefined || cached !== null) return;
    if (exceedsHighlightBudget(text)) return;
    let live = true;
    void highlightCode(text, lang).then((lines) => {
      if (live && lines !== null) setHighlighted({ text, lang, lines });
    });
    return () => {
      live = false;
    };
  }, [text, lang, cached]);
  if (cached !== null) return cached;
  if (highlighted === null || highlighted.lang !== lang) return null;
  return highlighted.text === text ? highlighted.lines : carryOver(highlighted, text);
}
