const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const NON_CJK_WORD_RE = /[\p{L}\p{N}]/u;
const MAX_QUERY_TERMS = 64;

const EN_QUERY_STOPWORDS = new Set([
  'a',
  'about',
  'again',
  'all',
  'also',
  'am',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'been',
  'being',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'get',
  'go',
  'going',
  'got',
  'had',
  'has',
  'have',
  'he',
  'her',
  'here',
  'him',
  'his',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'just',
  'keep',
  'make',
  'may',
  'me',
  'might',
  'mind',
  'more',
  'most',
  'must',
  'my',
  'need',
  'no',
  'not',
  'now',
  'of',
  'off',
  'on',
  'only',
  'or',
  'our',
  'out',
  'over',
  'shall',
  'she',
  'should',
  'so',
  'some',
  'still',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'to',
  'too',
  'under',
  'up',
  'use',
  'used',
  'using',
  'very',
  'want',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'whom',
  'whose',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const CJK_QUERY_STOP_PHRASES_RE =
  /(?:为什么|当前|目前|现在|应该|需要|可以|请问|什么|哪个|哪些|哪里|怎么|怎样|如何|多少|如果|或者|还是|以及|关于|一个|这个|那个|一下|时候|最近)/gu;

const CJK_QUERY_STOP_CHARS = new Set([
  '的',
  '了',
  '在',
  '是',
  '我',
  '有',
  '和',
  '就',
  '不',
  '都',
  '个',
  '也',
  '很',
  '到',
  '要',
  '去',
  '你',
  '会',
  '着',
  '没',
  '这',
  '那',
  '里',
  '呢',
  '吗',
  '啊',
  '吧',
  '呀',
  '哦',
  '把',
  '被',
  '给',
  '让',
  '从',
  '对',
  '与',
  '及',
  '或',
  '而',
  '但',
  '哪',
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

function queryTokenPriority(token: string): number {
  if (/\d/.test(token)) return 0;
  if (!CJK_RE.test(token) && token.length >= 4) return 1;
  return 2;
}

export function extractSearchQueryTokens(query: string): string[] {
  const norm = query.normalize('NFKC').toLowerCase();
  const cjkCleaned = norm.replace(CJK_QUERY_STOP_PHRASES_RE, ' ');
  const tokens = new Set<string>();
  let cjkRun = '';
  let asciiRun = '';

  const flushCjk = () => {
    if (cjkRun.length === 1) {
      if (!CJK_QUERY_STOP_CHARS.has(cjkRun)) tokens.add(cjkRun);
    } else if (cjkRun.length >= 2) {
      for (let i = 1; i < cjkRun.length; i++) {
        tokens.add(`${cjkRun[i - 1]}${cjkRun[i]}`);
      }
    }
    cjkRun = '';
  };

  const flushAscii = () => {
    if (asciiRun.length > 0) {
      if (!EN_QUERY_STOPWORDS.has(asciiRun)) tokens.add(asciiRun);
      asciiRun = '';
    }
  };

  for (const char of cjkCleaned) {
    if (CJK_RE.test(char)) {
      flushAscii();
      if (CJK_QUERY_STOP_CHARS.has(char)) {
        flushCjk();
      } else {
        cjkRun += char;
      }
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

  const raw = tokens.size > 0 ? [...tokens] : tokenizeCjkBigrams(query);
  const buckets: [string[], string[], string[]] = [[], [], []];
  for (const token of raw) {
    buckets[queryTokenPriority(token)]?.push(token);
  }
  return [...buckets[0], ...buckets[1], ...buckets[2]].slice(0, MAX_QUERY_TERMS);
}

function escapeFtsTerm(term: string): string {
  const clean = term.replaceAll('\0', '');
  if (clean === '') return '';
  return `"${clean.replaceAll('"', '""')}"`;
}

export function buildBigramMatchQuery(query: string): string {
  const terms: string[] = [];
  for (const token of extractSearchQueryTokens(query)) {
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
