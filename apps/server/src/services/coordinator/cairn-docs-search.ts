import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

export type DocsSearchLang = 'en' | 'zh';

const CAIRN_DOCS_BUNDLE_FILENAME = 'cairn-docs.json.gz';

export interface CairnDocsSearchInput {
  readonly query: string;
  readonly lang?: DocsSearchLang | string;
  readonly limit?: number;
  readonly rootDir?: string;
  readonly bundlePath?: string;
}

export interface CairnDocsSearchHit {
  readonly title: string;
  readonly path: string;
  readonly url?: string;
  readonly heading: string;
  readonly snippet: string;
  readonly score: number;
}

interface IndexedSection {
  readonly title: string;
  readonly path: string;
  readonly url?: string;
  readonly heading: string;
  readonly body: string;
  readonly lang: DocsSearchLang;
  readonly isSiteDoc: boolean;
  readonly termFreq: ReadonlyMap<string, number>;
  readonly docLength: number;
}

interface DocsIndex {
  readonly sections: readonly IndexedSection[];
  readonly df: ReadonlyMap<string, number>;
  readonly avgDocLength: number;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const SNIPPET_CHARS = 220;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const PUBLIC_BASE_URL = 'https://cairne.org';
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/gu;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9._/-]*/g;

const indexCache = new Map<string, DocsIndex>();

function toPosixPath(filePath: string): string {
  return filePath.split('\\').join('/');
}

type DocsSource =
  | { readonly kind: 'bundle'; readonly path: string }
  | { readonly kind: 'fs'; readonly path: string };

function isCairnDocsRepoRoot(dir: string): boolean {
  return (
    existsSync(join(dir, 'site', 'src', 'content', 'docs')) ||
    existsSync(join(dir, 'site', 'public', 'llms.txt')) ||
    existsSync(join(dir, 'docs', 'getting-started.md'))
  );
}

function resolveDocsSource(
  input: Pick<CairnDocsSearchInput, 'rootDir' | 'bundlePath'>,
): DocsSource {
  if (input.bundlePath !== undefined && input.bundlePath.trim() !== '') {
    return { kind: 'bundle', path: resolve(input.bundlePath) };
  }
  if (input.rootDir !== undefined && input.rootDir.trim() !== '') {
    return { kind: 'fs', path: resolve(input.rootDir) };
  }
  const adjacentBundle = join(import.meta.dirname, CAIRN_DOCS_BUNDLE_FILENAME);
  if (existsSync(adjacentBundle)) {
    return { kind: 'bundle', path: adjacentBundle };
  }
  for (const start of [import.meta.dirname, process.cwd()]) {
    let current = resolve(start);
    for (let depth = 0; depth < 8; depth += 1) {
      if (isCairnDocsRepoRoot(current)) {
        return { kind: 'fs', path: current };
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return { kind: 'fs', path: process.cwd() };
}

function walkDocFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDocFiles(full, out);
    } else if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith('.mdx'))) {
      out.push(full);
    }
  }
}

function slugifyHeading(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function publicUrlFor(
  relPath: string,
  heading: string,
  isRootSection: boolean,
): string | undefined {
  if (relPath === 'site/public/llms.txt') return `${PUBLIC_BASE_URL}/llms.txt`;
  const publicDocsPrefix = 'site/public/docs/';
  if (relPath.startsWith(publicDocsPrefix)) {
    const baseUrl = `${PUBLIC_BASE_URL}/docs/${relPath.slice(publicDocsPrefix.length)}`;
    if (isRootSection) return baseUrl;
    const anchor = slugifyHeading(heading);
    return anchor === '' ? baseUrl : `${baseUrl}#${anchor}`;
  }
  const sitePrefix = 'site/src/content/docs/';
  if (!relPath.startsWith(sitePrefix)) return undefined;
  let slug = relPath.slice(sitePrefix.length).replace(/\.(?:mdx|md)$/i, '');
  if (slug === 'index') slug = '';
  else if (slug.endsWith('/index')) slug = slug.slice(0, -'/index'.length);
  const baseUrl = slug === '' ? `${PUBLIC_BASE_URL}/` : `${PUBLIC_BASE_URL}/${slug}/`;
  if (isRootSection) return baseUrl;
  const anchor = slugifyHeading(heading);
  return anchor === '' ? baseUrl : `${baseUrl}#${anchor}`;
}

function parseFrontmatter(raw: string): {
  readonly title: string | null;
  readonly description: string | null;
  readonly content: string;
} {
  if (!raw.startsWith('---\n') && !raw.startsWith('---\r\n')) {
    return { title: null, description: null, content: raw };
  }
  const endMatch = /\r?\n---\r?\n/.exec(raw.slice(4));
  if (endMatch === null) return { title: null, description: null, content: raw };
  const frontmatterText = raw.slice(4, 4 + endMatch.index);
  const content = raw.slice(4 + endMatch.index + endMatch[0].length);
  let title: string | null = null;
  let description: string | null = null;
  for (const line of frontmatterText.split(/\r?\n/)) {
    const trimmed = line.trim();
    const titleMatch = /^title:\s*(.+)$/.exec(trimmed);
    if (titleMatch?.[1] !== undefined) {
      title = titleMatch[1].trim().replace(/^['"]|['"]$/g, '');
      continue;
    }
    const descMatch = /^description:\s*(.+)$/.exec(trimmed);
    if (descMatch?.[1] !== undefined) {
      description = descMatch[1].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return { title, description, content };
}

function cleanMarkdownBody(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*import\s+.+\s+from\s+['"][^'"]+['"];?\s*$/.test(line))
    .join('\n')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '\n')
    .replace(/<\/?[A-Z][A-Za-z0-9]*\b[^>]*>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\r?\n{3,}/g, '\n\n')
    .trim();
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  for (const match of lower.matchAll(ASCII_TOKEN_RE)) {
    const raw = match[0];
    if (raw.length >= 2) tokens.push(raw);
    const parts = raw.split(/[._/-]+/).filter((part) => part.length >= 2);
    if (parts.length > 1) {
      for (const part of parts) tokens.push(part);
    }
  }
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch !== undefined) tokens.push(ch);
      if (i + 1 < chars.length) {
        const next = chars[i + 1];
        if (ch !== undefined && next !== undefined) tokens.push(`${ch}${next}`);
      }
    }
  }
  return tokens;
}

function detectSectionLang(relPath: string, text: string): DocsSearchLang {
  if (relPath.startsWith('site/src/content/docs/zh-cn/')) return 'zh';
  let cjkCount = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjkCount += 1;
  }
  return cjkCount >= 8 ? 'zh' : 'en';
}

function parseDocumentSections(relPath: string, raw: string): IndexedSection[] {
  const { title: fmTitle, description, content } = parseFrontmatter(raw);
  const fallbackTitle = basename(relPath).replace(/\.(?:mdx|md|txt)$/i, '');
  const lines = content.split(/\r?\n/);

  let docTitle = fmTitle;
  let inFence = false;
  let currentHeading: string | null = null;
  let currentLines: string[] = [];
  const rawSections: Array<{ heading: string | null; lines: string[]; isRoot: boolean }> = [];

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      currentLines.push(line);
      continue;
    }
    if (!inFence) {
      const headingMatch = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
      if (headingMatch !== null) {
        const level = headingMatch[1]?.length ?? 1;
        const headingText = (headingMatch[2] ?? '').trim();
        if (level === 1 && docTitle === null && headingText !== '') docTitle = headingText;
        if (currentLines.some((item) => item.trim() !== '')) {
          rawSections.push({
            heading: currentHeading,
            lines: currentLines,
            isRoot: currentHeading === null,
          });
        }
        currentHeading = headingText;
        currentLines = [];
        continue;
      }
    }
    currentLines.push(line);
  }

  if (currentLines.some((item) => item.trim() !== '')) {
    rawSections.push({
      heading: currentHeading,
      lines: currentLines,
      isRoot: currentHeading === null,
    });
  }

  const resolvedTitle = docTitle ?? fallbackTitle;
  const sections: IndexedSection[] = [];
  const isSiteDoc = relPath.startsWith('site/');

  for (const section of rawSections) {
    const cleaned = cleanMarkdownBody(section.lines.join('\n'));
    const body =
      section.isRoot && description !== null && !cleaned.includes(description)
        ? `${description}\n${cleaned}`.trim()
        : cleaned;
    if (body === '') continue;
    const heading = section.heading ?? resolvedTitle;
    const titleTokens = tokenize(resolvedTitle);
    const headingTokens = tokenize(heading);
    const pathTokens = tokenize(
      relPath
        .replace(/^(?:site\/src\/content\/docs\/|site\/public\/|docs\/)/, '')
        .replace(/\.(?:mdx|md|txt)$/i, ''),
    );
    const bodyTokens = tokenize(body);
    const termFreq = new Map<string, number>();
    for (const token of titleTokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 3);
    for (const token of headingTokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 2.5);
    for (const token of pathTokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 1.5);
    for (const token of bodyTokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
    const docLength = Math.max(
      1,
      titleTokens.length + headingTokens.length + pathTokens.length + bodyTokens.length,
    );
    const url = publicUrlFor(relPath, heading, section.isRoot || heading === resolvedTitle);
    const lang = detectSectionLang(relPath, `${resolvedTitle} ${heading} ${body}`);
    sections.push({
      title: resolvedTitle,
      path: relPath,
      ...(url !== undefined ? { url } : {}),
      heading,
      body,
      lang,
      isSiteDoc,
      termFreq,
      docLength,
    });
  }
  return sections;
}

function buildIndexFromDocuments(
  documents: ReadonlyArray<{ readonly relPath: string; readonly raw: string }>,
): DocsIndex {
  const sections: IndexedSection[] = [];
  for (const doc of documents) {
    sections.push(...parseDocumentSections(doc.relPath, doc.raw));
  }

  const df = new Map<string, number>();
  let totalLength = 0;
  for (const section of sections) {
    totalLength += section.docLength;
    for (const term of section.termFreq.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  return {
    sections,
    df,
    avgDocLength: sections.length > 0 ? totalLength / sections.length : 1,
  };
}

function buildIndexFromFs(rootDir: string): DocsIndex {
  const files: string[] = [];
  walkDocFiles(join(rootDir, 'docs'), files);
  walkDocFiles(join(rootDir, 'site', 'src', 'content', 'docs'), files);
  walkDocFiles(join(rootDir, 'site', 'public', 'docs'), files);
  const llmsTxt = join(rootDir, 'site', 'public', 'llms.txt');
  if (existsSync(llmsTxt)) files.push(llmsTxt);

  const documents: Array<{ relPath: string; raw: string }> = [];
  for (const absPath of files) {
    const relPath = toPosixPath(relative(rootDir, absPath));
    try {
      documents.push({ relPath, raw: readFileSync(absPath, 'utf8') });
    } catch (err) {
      console.warn('[cairn-docs-search] failed to read doc file', {
        relPath,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return buildIndexFromDocuments(documents);
}

function buildIndexFromBundle(bundlePath: string): DocsIndex {
  try {
    const parsed: unknown = JSON.parse(gunzipSync(readFileSync(bundlePath)).toString('utf8'));
    const rawDocs =
      parsed !== null &&
      typeof parsed === 'object' &&
      'documents' in parsed &&
      Array.isArray(parsed.documents)
        ? parsed.documents
        : [];
    const documents: Array<{ relPath: string; raw: string }> = [];
    for (const item of rawDocs) {
      if (
        item !== null &&
        typeof item === 'object' &&
        'path' in item &&
        'content' in item &&
        typeof item.path === 'string' &&
        typeof item.content === 'string'
      ) {
        documents.push({ relPath: toPosixPath(item.path), raw: item.content });
      }
    }
    return buildIndexFromDocuments(documents);
  } catch (err) {
    console.warn('[cairn-docs-search] failed to read bundled docs archive', {
      bundlePath,
      err: err instanceof Error ? err.message : String(err),
    });
    return { sections: [], df: new Map(), avgDocLength: 1 };
  }
}

function getIndex(source: DocsSource): DocsIndex {
  const cacheKey = `${source.kind}:${source.path}`;
  const cached = indexCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const built =
    source.kind === 'bundle' ? buildIndexFromBundle(source.path) : buildIndexFromFs(source.path);
  indexCache.set(cacheKey, built);
  return built;
}

function normalizeLang(lang: string | undefined, query: string): DocsSearchLang | null {
  if (lang !== undefined) {
    const lowered = lang.trim().toLowerCase();
    if (lowered === 'zh' || lowered === 'zh-cn' || lowered === 'zh-hans') return 'zh';
    if (lowered === 'en' || lowered === 'en-us') return 'en';
  }
  return CJK_RE.test(query) ? 'zh' : null;
}

function extractSnippet(body: string, queryTerms: readonly string[]): string {
  const compact = body.replace(/\s+/g, ' ').trim();
  const chars = [...compact];
  if (chars.length <= SNIPPET_CHARS) return compact;
  const lower = compact.toLowerCase();
  let bestPos = -1;
  for (const term of queryTerms) {
    if (term.length < 2) continue;
    const pos = lower.indexOf(term);
    if (pos >= 0 && (bestPos === -1 || pos < bestPos)) bestPos = pos;
  }
  const startUnits = bestPos >= 0 ? Math.max(0, bestPos - 60) : 0;
  const start = [...compact.slice(0, startUnits)].length;
  const slice = chars
    .slice(start, start + SNIPPET_CHARS)
    .join('')
    .trim();
  return `${start > 0 ? '…' : ''}${slice}${start + SNIPPET_CHARS < chars.length ? '…' : ''}`;
}

export function searchCairnDocs(input: CairnDocsSearchInput): CairnDocsSearchHit[] {
  const query = input.query.trim();
  if (query === '') return [];
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const index = getIndex(resolveDocsSource(input));
  if (index.sections.length === 0) return [];
  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0) return [];

  const preferredLang = normalizeLang(input.lang, query);
  const loweredQuery = query.toLowerCase();
  const totalDocs = index.sections.length;
  const scored: Array<{ score: number; section: IndexedSection }> = [];

  for (const section of index.sections) {
    let rawScore = 0;
    let matchedTerms = 0;
    for (const term of queryTokens) {
      const tf = section.termFreq.get(term);
      if (tf === undefined || tf <= 0) continue;
      matchedTerms += 1;
      const docFreq = index.df.get(term) ?? 1;
      const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (section.docLength / index.avgDocLength));
      rawScore += idf * ((tf * (BM25_K1 + 1)) / denom);
    }
    if (matchedTerms === 0 || rawScore <= 0) continue;
    let finalScore = rawScore * (0.7 + 0.3 * (matchedTerms / queryTokens.length));
    if (
      section.title.toLowerCase().includes(loweredQuery) ||
      section.heading.toLowerCase().includes(loweredQuery)
    ) {
      finalScore *= 1.35;
    } else if (section.body.toLowerCase().includes(loweredQuery)) {
      finalScore *= 1.15;
    }
    if (preferredLang !== null) {
      finalScore *= section.lang === preferredLang ? 1.4 : 0.45;
    }
    if (section.isSiteDoc) finalScore *= 1.05;
    scored.push({ score: Math.round(finalScore * 1000) / 1000, section });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.section.isSiteDoc !== b.section.isSiteDoc) return a.section.isSiteDoc ? -1 : 1;
    return a.section.path.localeCompare(b.section.path);
  });

  const hits: CairnDocsSearchHit[] = [];
  const perFileCount = new Map<string, number>();
  for (const item of scored) {
    const count = perFileCount.get(item.section.path) ?? 0;
    if (count >= 2) continue;
    perFileCount.set(item.section.path, count + 1);
    hits.push({
      title: item.section.title,
      path: item.section.path,
      ...(item.section.url !== undefined ? { url: item.section.url } : {}),
      heading: item.section.heading,
      snippet: extractSnippet(item.section.body, queryTokens),
      score: item.score,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}
