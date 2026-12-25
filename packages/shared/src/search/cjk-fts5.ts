const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const NON_CJK_WORD_RE = /[\p{L}\p{N}]/u;
const MAX_QUERY_TERMS = 64;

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

function escapeFtsTerm(term: string): string {
  const clean = term.replaceAll('\0', '');
  if (clean === '') return '';
  return `"${clean.replaceAll('"', '""')}"`;
}

export function buildBigramMatchQuery(query: string): string {
  const terms: string[] = [];
  for (const token of tokenizeCjkBigrams(query)) {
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
