const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const NON_CJK_WORD_RE = /[\p{L}\p{N}]/u;
const MAX_QUERY_TERMS = 64;
const SINGLE_ASCII_LETTER_RE = /^[a-z]$/;
const DIGIT_RE = /\d/;
const LONG_ASCII_TOKEN_RE = /^[a-z0-9_-]{5,}$/;
const LOWER_ALPHA_STEM_RE = /^[a-z]{4,}$/;
const MIXED_CASE_OR_PUNCT_RE = /[a-z][A-Z]|[._-]|\d/;
const ASCII_WORD_RE = /[a-z0-9][a-z0-9_-]{2,}/gi;
const ES_STEM_RE = /(?:sh|ch|x|z|s)es$/;
const S_STEM_KEEP_RE = /(?:ss|us|is)$/;

const EN_QUERY_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'do',
  'does',
  'did',
  'have',
  'has',
  'had',
  'what',
  'which',
  'who',
  'whom',
  'whose',
  'where',
  'when',
  'why',
  'how',
  'can',
  'could',
  'should',
  'would',
  'will',
  'may',
  'might',
  'must',
  'to',
  'of',
  'in',
  'on',
  'at',
  'for',
  'from',
  'by',
  'with',
  'about',
  'into',
  'through',
  'during',
  'before',
  'after',
  'above',
  'below',
  'between',
  'under',
  'again',
  'further',
  'then',
  'once',
  'here',
  'there',
  'all',
  'any',
  'both',
  'each',
  'few',
  'more',
  'most',
  'other',
  'some',
  'such',
  'no',
  'nor',
  'not',
  'only',
  'own',
  'same',
  'so',
  'than',
  'too',
  'very',
  'i',
  'me',
  'my',
  'we',
  'our',
  'you',
  'your',
  'he',
  'him',
  'his',
  'she',
  'her',
  'it',
  'its',
  'they',
  'them',
  'their',
  'this',
  'that',
  'these',
  'those',
  'and',
  'or',
  'but',
  'if',
  'as',
  'until',
  'while',
  'please',
  'tell',
  'check',
  'find',
  'look',
  'remember',
  'record',
  'memory',
  'memories',
]);

const CJK_QUERY_STOPWORDS = new Set([
  '什么',
  '哪个',
  '哪些',
  '当前',
  '怎么',
  '如何',
  '是否',
  '可以',
  '请问',
  '帮我',
  '一下',
  '我们',
  '我的',
  '你的',
  '他的',
  '她的',
  '它的',
  '这个',
  '那个',
  '这些',
  '那些',
  '还有',
  '以及',
  '关于',
  '记录',
  '记忆',
  '多少',
]);

export function tokenizeCjkBigrams(text: string): string[] {
  const tokens = new Set<string>();
  const norm = text.normalize('NFKC').toLowerCase();
  let cjkRun = '';
  let asciiRun = '';

  const flushCjk = () => {
    if (cjkRun.length === 1) {
      tokens.add(cjkRun);
    } else if (cjkRun.length >= 2) {
      for (let i = 1; i < cjkRun.length; i++) {
        tokens.add(`${cjkRun[i - 1]}${cjkRun[i]}`);
      }
    }
    cjkRun = '';
  };

  const flushAscii = () => {
    if (asciiRun.length > 0) {
      tokens.add(asciiRun);
      asciiRun = '';
    }
  };

  for (const char of norm) {
    if (CJK_RE.test(char)) {
      flushAscii();
      cjkRun += char;
    } else if (NON_CJK_WORD_RE.test(char)) {
      flushCjk();
      asciiRun += char;
    } else {
      flushCjk();
      flushAscii();
    }
  }
  flushCjk();
  flushAscii();
  return [...tokens];
}

export function stemEnglishWord(word: string): string {
  const w = word.normalize('NFKC').toLowerCase();
  if (!LOWER_ALPHA_STEM_RE.test(w)) return w;
  if (w.endsWith('ies') && w.length >= 5) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ied') && w.length >= 5) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ing') && w.length >= 6) {
    let s = w.slice(0, -3);
    if (s.length >= 4 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
    return s;
  }
  if (w.endsWith('ed') && w.length >= 5) {
    let s = w.slice(0, -2);
    if (s.length >= 4 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
    return s;
  }
  if (w.endsWith('ic') && w.length >= 6) return w.slice(0, -2);
  if (w.endsWith('y') && w.length >= 6 && !w.endsWith('ly')) return w.slice(0, -1);
  if (w.endsWith('es') && w.length >= 5 && ES_STEM_RE.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !S_STEM_KEEP_RE.test(w)) return w.slice(0, -1);
  return w;
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

function isCompoundSep(code: number): boolean {
  return code === 46 || code === 95 || code === 45;
}

function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && isCompoundSep(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function extractCompoundIdentifiers(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase();
  const seen = new Set<string>();
  let i = 0;
  while (i < norm.length) {
    if (!isAsciiAlnum(norm.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < norm.length && isAsciiAlnum(norm.charCodeAt(i))) {
      i += 1;
    }
    let sepCount = 0;
    while (
      i + 1 < norm.length &&
      isCompoundSep(norm.charCodeAt(i)) &&
      isAsciiAlnum(norm.charCodeAt(i + 1))
    ) {
      sepCount += 1;
      i += 1;
      while (i < norm.length && isAsciiAlnum(norm.charCodeAt(i))) {
        i += 1;
      }
    }
    if (sepCount > 0 && i - start >= 3) {
      let normalized = '';
      for (let j = start; j < i; j += 1) {
        const ch = norm[j];
        normalized += ch === '.' || ch === '-' ? '_' : ch;
      }
      seen.add(normalized);
    }
  }
  return [...seen];
}

export function tokenizeSearchIndexTerms(text: string): string[] {
  const terms = new Set<string>(tokenizeCjkBigrams(text));
  for (const token of [...terms]) {
    const stem = stemEnglishWord(token);
    if (stem !== token && stem.length >= 4) terms.add(stem);
  }
  for (const compound of extractCompoundIdentifiers(text)) {
    terms.add(compound);
  }
  return [...terms];
}

export function extractQueryEntityTokens(query: string): Set<string> {
  const norm = query.normalize('NFKC');
  const entities = new Set<string>();
  for (const compound of extractCompoundIdentifiers(norm)) {
    entities.add(compound);
  }
  const hasCjk = CJK_RE.test(norm);
  if (hasCjk) {
    for (const match of norm.matchAll(ASCII_WORD_RE)) {
      const lower = match[0].toLowerCase();
      if (!EN_QUERY_STOPWORDS.has(lower)) entities.add(lower);
    }
  }
  const capRe = /[A-Z][A-Za-z0-9_.-]{2,}/g;
  for (const match of norm.matchAll(capRe)) {
    const raw = trimTrailingSeparators(match[0]);
    if (raw.length < 3) continue;
    const idx = match.index ?? 0;
    const prefix = norm.slice(0, idx);
    const atSentenceStart = prefix.trim() === '' || /[?!.]\s*$/.test(prefix);
    const lower = raw.toLowerCase();
    if (EN_QUERY_STOPWORDS.has(lower)) continue;
    if (!atSentenceStart || MIXED_CASE_OR_PUNCT_RE.test(raw)) {
      entities.add(lower);
      for (const part of lower.split(/[._-]+/)) {
        if (part.length >= 2 && !EN_QUERY_STOPWORDS.has(part)) entities.add(part);
      }
    }
  }
  for (const token of extractSearchQueryTokens(norm)) {
    if (DIGIT_RE.test(token)) entities.add(token);
  }
  return entities;
}

export function extractSearchQueryTokens(query: string): string[] {
  const raw = tokenizeCjkBigrams(query);
  const filtered = raw.filter(
    (token) =>
      !SINGLE_ASCII_LETTER_RE.test(token) &&
      !EN_QUERY_STOPWORDS.has(token) &&
      !CJK_QUERY_STOPWORDS.has(token),
  );
  const active = filtered.length > 0 ? filtered : raw;
  const digitTokens: string[] = [];
  const longTokens: string[] = [];
  const normal: string[] = [];
  for (const token of active) {
    if (DIGIT_RE.test(token)) digitTokens.push(token);
    else if (LONG_ASCII_TOKEN_RE.test(token)) longTokens.push(token);
    else normal.push(token);
  }
  return [...digitTokens, ...longTokens, ...normal];
}

function escapeFtsTerm(term: string): string {
  const clean = term.replaceAll('\0', '');
  if (clean === '') return '';
  return `"${clean.replaceAll('"', '""')}"`;
}

export function buildBigramMatchQuery(query: string): string {
  const baseTokens = extractSearchQueryTokens(query);
  const expanded = new Set<string>(baseTokens);
  for (const compound of extractCompoundIdentifiers(query)) {
    expanded.add(compound);
  }
  for (const token of baseTokens) {
    const stem = stemEnglishWord(token);
    if (stem !== token && stem.length >= 4) expanded.add(stem);
  }
  const terms: string[] = [];
  for (const token of expanded) {
    const escaped = escapeFtsTerm(token);
    if (escaped !== '') terms.push(escaped);
    if (terms.length >= MAX_QUERY_TERMS) break;
  }
  return terms.join(' OR ');
}

export function buildTrigramMatchQuery(query: string): string {
  const norm = query.normalize('NFKC').toLowerCase();
  const groupClauses: string[] = [];
  let run = '';
  const flush = () => {
    if (run.length >= 3) {
      const trigrams: string[] = [];
      for (let i = 0; i <= run.length - 3; i++) {
        const tri = escapeFtsTerm(run.slice(i, i + 3));
        if (tri !== '') trigrams.push(tri);
        if (trigrams.length >= MAX_QUERY_TERMS) break;
      }
      const first = trigrams[0];
      if (trigrams.length === 1 && first !== undefined) {
        groupClauses.push(first);
      } else if (trigrams.length > 1) {
        groupClauses.push(`(${trigrams.join(' AND ')})`);
      }
    }
    run = '';
  };
  for (const char of norm) {
    if (CJK_RE.test(char) || NON_CJK_WORD_RE.test(char)) {
      run += char;
    } else {
      flush();
    }
  }
  flush();
  return groupClauses.slice(0, MAX_QUERY_TERMS).join(' OR ');
}
