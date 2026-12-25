import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderSiteArchitectureDoc } from '../docs/sync-site-architecture.mjs';

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../..');

let cachedRenderMermaid = null;

async function defaultRenderMermaid(source) {
  if (!cachedRenderMermaid) {
    const req = createRequire(join(WORKSPACE_ROOT, 'site/package.json'));
    const entry = req.resolve('pele');
    const mod = await import(pathToFileURL(entry).href);
    cachedRenderMermaid = mod.render;
  }
  return cachedRenderMermaid(source);
}

const REPO_PATH_PREFIXES = '(?:apps|packages|scripts|infra|docs|site|eval|integration)';
const BACKTICK_RE = /`([^`\n]+)`/g;
const PATH_TOKEN_RE = new RegExp(`^${REPO_PATH_PREFIXES}\\/[A-Za-z0-9._/@-]+$`);
const RETIRED_REPO_URL = 'github.com/xiechimon/cairn';
const RUNTIME_GENERATED_PATHS = new Set([
  'infra/compose/.env',
  'infra/compose/.env.nat',
  'infra/compose/compose.override.yaml',
]);

const PATH_CHECK_DIRS = [
  'docs/architecture',
  'docs/adr',
  'docs/ops',
  'docs/deploy',
  'site/src/content/docs/docs/architecture',
  'site/src/content/docs/docs/adr',
  'site/src/content/docs/zh-cn/docs/architecture',
  'site/src/content/docs/zh-cn/docs/adr',
];

const PATH_CHECK_FILES = ['ARCHITECTURE.md', 'docs/README.md'];
const RETIRED_URL_FILES = ['ARCHITECTURE.md', 'CONTRIBUTING.md', 'SECURITY.md'];
const RETIRED_URL_DIRS = ['docs'];

const MERMAID_DIRS = [
  'docs/architecture',
  'docs/adr',
  'site/src/content/docs/docs/architecture',
  'site/src/content/docs/docs/adr',
  'site/src/content/docs/zh-cn/docs/architecture',
  'site/src/content/docs/zh-cn/docs/adr',
];

const MERMAID_FILES = ['ARCHITECTURE.md'];

const PARITY_PAIRS = [
  {
    name: 'architecture',
    canonicalDir: 'docs/architecture',
    enDir: 'site/src/content/docs/docs/architecture',
    zhDir: 'site/src/content/docs/zh-cn/docs/architecture',
  },
  {
    name: 'adr',
    canonicalDir: 'docs/adr',
    enDir: 'site/src/content/docs/docs/adr',
    zhDir: 'site/src/content/docs/zh-cn/docs/adr',
  },
];

function walkMarkdown(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, out);
    else if (entry.name.endsWith('.md') || entry.name.endsWith('.mdx')) out.push(full);
  }
  return out.sort();
}

export function extractRepoPaths(markdown) {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  const paths = new Set();
  for (const match of withoutFences.matchAll(BACKTICK_RE)) {
    const raw = match[1].trim();
    if (!raw || raw.includes(' ') || raw.includes('*') || raw.includes('<') || raw.includes('>')) {
      continue;
    }
    const cleaned = raw.replace(/:\d+(?::\d+)?$/, '').replace(/\/+$/, '');
    if (PATH_TOKEN_RE.test(cleaned)) {
      paths.add(cleaned);
    }
  }
  return [...paths];
}

export function extractMermaidBlocks(markdown) {
  const blocks = [];
  const fenceRe = /```mermaid[^\S\n]*\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(fenceRe)) {
    blocks.push(match[1].trim());
  }
  return blocks;
}

function listMdSlugs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort();
}

function collectFiles(repoRoot, singleFiles, dirs) {
  const files = new Set();
  for (const rel of singleFiles) {
    const abs = join(repoRoot, rel);
    if (existsSync(abs)) files.add(rel);
  }
  for (const relDir of dirs) {
    const absDir = join(repoRoot, relDir);
    for (const abs of walkMarkdown(absDir)) {
      const rel = abs.slice(repoRoot.length + 1).replaceAll('\\', '/');
      files.add(rel);
    }
  }
  return [...files].sort();
}

export async function validateDocsRepo({
  repoRoot = process.cwd(),
  renderDiagram = defaultRenderMermaid,
} = {}) {
  const errors = [];
  const pathFiles = collectFiles(repoRoot, PATH_CHECK_FILES, PATH_CHECK_DIRS);
  let checkedPaths = 0;

  for (const relFile of pathFiles) {
    const content = readFileSync(join(repoRoot, relFile), 'utf8');
    for (const refPath of extractRepoPaths(content)) {
      if (RUNTIME_GENERATED_PATHS.has(refPath)) continue;
      checkedPaths += 1;
      if (!existsSync(join(repoRoot, refPath))) {
        errors.push(`${relFile}: referenced path does not exist: ${refPath}`);
      }
    }
  }

  const urlFiles = collectFiles(repoRoot, RETIRED_URL_FILES, RETIRED_URL_DIRS);
  for (const relFile of urlFiles) {
    const content = readFileSync(join(repoRoot, relFile), 'utf8');
    if (content.includes(RETIRED_REPO_URL)) {
      errors.push(`${relFile}: still contains retired URL ${RETIRED_REPO_URL}`);
    }
  }

  const readmePath = join(repoRoot, 'docs/README.md');
  const readmeText = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : '';
  const manualPath = join(repoRoot, 'site/src/lib/manual.mjs');
  const manualText = existsSync(manualPath) ? readFileSync(manualPath, 'utf8') : '';

  for (const pair of PARITY_PAIRS) {
    const canonicalSlugs = listMdSlugs(join(repoRoot, pair.canonicalDir));
    const enSlugs = listMdSlugs(join(repoRoot, pair.enDir));
    const zhSlugs = listMdSlugs(join(repoRoot, pair.zhDir));

    for (const file of canonicalSlugs) {
      const slug = file.slice(0, -3);
      if (!enSlugs.includes(file)) {
        errors.push(
          `${pair.enDir}/${file}: missing English site page for ${pair.canonicalDir}/${file}`,
        );
      } else {
        const expected = renderSiteArchitectureDoc(
          readFileSync(join(repoRoot, pair.canonicalDir, file), 'utf8'),
          pair.name,
        );
        const actual = readFileSync(join(repoRoot, pair.enDir, file), 'utf8');
        if (actual !== expected) {
          errors.push(
            `${pair.enDir}/${file}: out of sync with ${pair.canonicalDir}/${file} (run node scripts/docs/sync-site-architecture.mjs)`,
          );
        }
      }
      if (!zhSlugs.includes(file)) {
        errors.push(
          `${pair.zhDir}/${file}: missing Simplified Chinese site page for ${pair.canonicalDir}/${file}`,
        );
      }
      if (readmeText && !readmeText.includes(`${pair.name}/${file}`)) {
        errors.push(`docs/README.md: missing index entry for ${pair.name}/${file}`);
      }
      if (manualText && !manualText.includes(`docs/${pair.name}/${slug}`)) {
        errors.push(`site/src/lib/manual.mjs: missing sidebar entry for docs/${pair.name}/${slug}`);
      }
    }

    for (const file of enSlugs) {
      if (!canonicalSlugs.includes(file)) {
        errors.push(
          `${pair.enDir}/${file}: extra English site page with no source in ${pair.canonicalDir}`,
        );
      }
    }
    for (const file of zhSlugs) {
      if (!canonicalSlugs.includes(file)) {
        errors.push(
          `${pair.zhDir}/${file}: extra Chinese site page with no source in ${pair.canonicalDir}`,
        );
      }
    }
  }

  const mermaidFiles = collectFiles(repoRoot, MERMAID_FILES, MERMAID_DIRS);
  let checkedDiagrams = 0;
  for (const relFile of mermaidFiles) {
    const content = readFileSync(join(repoRoot, relFile), 'utf8');
    const blocks = extractMermaidBlocks(content);
    for (let i = 0; i < blocks.length; i += 1) {
      checkedDiagrams += 1;
      try {
        const rendered = await renderDiagram(blocks[i]);
        if (!rendered || typeof rendered.svg !== 'string' || !rendered.svg.includes('<svg')) {
          errors.push(`${relFile}: mermaid block #${i + 1} produced no SVG output`);
        }
      } catch (err) {
        errors.push(
          `${relFile}: mermaid block #${i + 1} failed to render: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedFiles: pathFiles.length,
    checkedPaths,
    checkedDiagrams,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const repoRoot = resolve(import.meta.dirname, '../..');
  const result = await validateDocsRepo({ repoRoot });
  if (result.ok) {
    console.log(
      `[docs-path-gate] PASS (${result.checkedFiles} file(s), ${result.checkedPaths} path(s), ${result.checkedDiagrams} mermaid diagram(s))`,
    );
    process.exit(0);
  }
  for (const err of result.errors) {
    console.error(`[docs-path-gate] FAIL: ${err}`);
  }
  console.error(`[docs-path-gate] ${result.errors.length} violation(s)`);
  process.exit(1);
}
