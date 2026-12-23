import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SYNC_SECTIONS = [
  {
    srcDir: 'docs/architecture',
    dstDir: 'site/src/content/docs/docs/architecture',
    section: 'architecture',
  },
  { srcDir: 'docs/adr', dstDir: 'site/src/content/docs/docs/adr', section: 'adr' },
];

const REPO_URL = 'https://github.com/cairn-workspace/cairn/blob/main';

function firstParagraphDescription(body) {
  const cleaned = body.replace(/^# .+\n+/, '').replace(/```[\s\S]*?```/g, '');
  const blocks = cleaned
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(
      (block) =>
        block.length > 0 &&
        !block.startsWith('#') &&
        !block.startsWith('|') &&
        !block.startsWith('- ') &&
        !block.startsWith('1. '),
    );
  const raw = (blocks[0] ?? 'Cairn engineering architecture reference.')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length <= 160) return raw;
  return `${raw.slice(0, 157).trimEnd()}...`;
}

function rewriteRelativeLinks(body, section) {
  return body.replace(/\]\(([^)]+)\)/g, (full, rawHref) => {
    const href = rawHref.trim();
    if (/^(https?:|mailto:|#)/.test(href)) return full;
    if (/^\.\.\/adr\/([^/]+)\.md(#.*)?$/.test(href)) {
      const m = /^\.\.\/adr\/([^/]+)\.md(#.*)?$/.exec(href);
      return `](/docs/adr/${m[1]}/${m[2] ?? ''})`;
    }
    if (/^\.\.\/architecture\/([^/]+)\.md(#.*)?$/.test(href)) {
      const m = /^\.\.\/architecture\/([^/]+)\.md(#.*)?$/.exec(href);
      return `](/docs/architecture/${m[1]}/${m[2] ?? ''})`;
    }
    if (/^\.\/([^/]+)\.md(#.*)?$/.test(href)) {
      const m = /^\.\/([^/]+)\.md(#.*)?$/.exec(href);
      return `](/docs/${section}/${m[1]}/${m[2] ?? ''})`;
    }
    if (/^\.\.\/(ops|deploy|security)\/(.+)$/.test(href)) {
      return `](${REPO_URL}/docs/${href.slice(3)})`;
    }
    return full;
  });
}

function yamlString(value) {
  return JSON.stringify(String(value));
}

export function renderSiteArchitectureDoc(rawSource, section) {
  const normalized = rawSource.replace(/\r\n/g, '\n');
  const titleMatch = /^# (.+)\n/.exec(normalized);
  if (!titleMatch) {
    throw new Error(`Missing top-level H1 heading in ${section} document`);
  }
  const title = titleMatch[1].trim();
  const bodyWithoutH1 = normalized.slice(titleMatch[0].length).replace(/^\n+/, '');
  const description = firstParagraphDescription(normalized);
  const rewrittenBody = rewriteRelativeLinks(bodyWithoutH1, section).trimEnd();
  return `---\ntitle: ${yamlString(title)}\ndescription: ${yamlString(description)}\n---\n\n${rewrittenBody}\n`;
}

export function syncSiteArchitecture({ repoRoot = process.cwd(), checkOnly = false } = {}) {
  const drifted = [];
  let checked = 0;

  for (const { srcDir, dstDir, section } of SYNC_SECTIONS) {
    const absSrcDir = join(repoRoot, srcDir);
    const absDstDir = join(repoRoot, dstDir);
    if (!existsSync(absSrcDir)) continue;
    if (!checkOnly) mkdirSync(absDstDir, { recursive: true });
    const files = readdirSync(absSrcDir)
      .filter((name) => name.endsWith('.md'))
      .sort();

    for (const file of files) {
      checked += 1;
      const srcPath = join(absSrcDir, file);
      const dstPath = join(absDstDir, file);
      const expected = renderSiteArchitectureDoc(readFileSync(srcPath, 'utf8'), section);
      const actual = existsSync(dstPath) ? readFileSync(dstPath, 'utf8') : null;
      if (actual !== expected) {
        drifted.push(`${dstDir}/${file}`);
        if (!checkOnly) writeFileSync(dstPath, expected, 'utf8');
      }
    }
  }

  return { ok: !checkOnly || drifted.length === 0, checked, drifted };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const checkOnly = process.argv.includes('--check');
  const repoRoot = resolve(import.meta.dirname, '../..');
  const result = syncSiteArchitecture({ repoRoot, checkOnly });
  if (checkOnly && !result.ok) {
    for (const file of result.drifted) {
      console.error(`[sync-site-architecture] DRIFT: ${file}`);
    }
    console.error(
      `[sync-site-architecture] Run "node scripts/docs/sync-site-architecture.mjs" to sync ${result.drifted.length} file(s)`,
    );
    process.exit(1);
  }
  console.log(
    `[sync-site-architecture] ${checkOnly ? 'CHECK PASS' : 'SYNCED'} (${result.checked} file(s), ${result.drifted.length} updated)`,
  );
}
