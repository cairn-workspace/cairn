#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const CORE_ARCH_PREFIXES = [
  'apps/daemon/src/runtime/',
  'apps/server/src/services/',
  'packages/oar-runtime/src/',
  '.github/workflows/',
];
const NON_TRIVIAL_TITLE_RE = /^(?:feat|refactor)(?:\([^)]*\))?!?:/i;
const ARCH_MD_FILE_RE = /\.md$/i;
const ARCH_INDEX_LINK_RE = /(?:\.\/)?docs\/architecture\/([A-Za-z0-9._-]+\.md)/g;
const DOCS_README_LINK_RE = /(?:\.\/)?(?:docs\/)?architecture\/([A-Za-z0-9._-]+\.md)/g;
const PRIOR_ART_HEADING_RE = /^#{1,6}\s+Prior\s+Art\b[^\n]*$/im;
const PRIOR_ART_INLINE_RE = /^\s*(?:[-*]\s*)?\*{0,2}Prior\s+art\*{0,2}\s*:\s*(.+)$/im;
const BARE_NA_RE = /^n\/?a\.?$/i;

function extractMatches(text, regex) {
  const names = new Set();
  for (const match of String(text ?? '').matchAll(regex)) {
    names.add(match[1]);
  }
  return names;
}

export function checkArchitectureDocIndex(rootDir = DEFAULT_ROOT) {
  const errors = [];
  const archDir = join(rootDir, 'docs', 'architecture');
  const archIndexPath = join(rootDir, 'ARCHITECTURE.md');
  const docsReadmePath = join(rootDir, 'docs', 'README.md');

  if (!existsSync(archDir)) {
    return { ok: false, errors: [`Missing directory: docs/architecture`] };
  }
  if (!existsSync(archIndexPath)) {
    return { ok: false, errors: [`Missing file: ARCHITECTURE.md`] };
  }
  if (!existsSync(docsReadmePath)) {
    return { ok: false, errors: [`Missing file: docs/README.md`] };
  }

  const diskFiles = readdirSync(archDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && ARCH_MD_FILE_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const diskSet = new Set(diskFiles);

  const archIndexText = readFileSync(archIndexPath, 'utf8');
  const docsReadmeText = readFileSync(docsReadmePath, 'utf8');
  const archIndexLinks = extractMatches(archIndexText, ARCH_INDEX_LINK_RE);
  const docsReadmeLinks = extractMatches(docsReadmeText, DOCS_README_LINK_RE);

  for (const file of diskFiles) {
    if (!archIndexLinks.has(file)) {
      errors.push(`docs/architecture/${file} is not linked from ARCHITECTURE.md`);
    }
    if (!docsReadmeLinks.has(file)) {
      errors.push(`docs/architecture/${file} is not linked from docs/README.md`);
    }
  }

  for (const linked of [...archIndexLinks].sort()) {
    if (!diskSet.has(linked)) {
      errors.push(`ARCHITECTURE.md links to missing file docs/architecture/${linked}`);
    }
  }
  for (const linked of [...docsReadmeLinks].sort()) {
    if (!diskSet.has(linked)) {
      errors.push(`docs/README.md links to missing file docs/architecture/${linked}`);
    }
  }

  return {
    ok: errors.length === 0,
    diskCount: diskFiles.length,
    errors,
  };
}

export function normalizeChangedFiles(changedFiles = []) {
  return changedFiles
    .flatMap((entry) => String(entry ?? '').split(','))
    .map((entry) => entry.replaceAll('\\', '/').trim())
    .filter(Boolean);
}

export function findCoreArchFiles(changedFiles = []) {
  return normalizeChangedFiles(changedFiles).filter((filePath) =>
    CORE_ARCH_PREFIXES.some((prefix) => filePath.startsWith(prefix)),
  );
}

export function hasPriorArtSection(body = '') {
  const text = String(body ?? '');
  const headingMatch = PRIOR_ART_HEADING_RE.exec(text);
  if (headingMatch) {
    const start = headingMatch.index + headingMatch[0].length;
    const rest = text.slice(start);
    const nextHeading = /\n#{1,6}\s+/.exec(rest);
    const sectionContent = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
    if (sectionContent.length > 0 && !BARE_NA_RE.test(sectionContent)) {
      return true;
    }
  }

  const inlineMatch = PRIOR_ART_INLINE_RE.exec(text);
  if (inlineMatch) {
    const value = inlineMatch[1].trim();
    if (value.length > 0 && !BARE_NA_RE.test(value)) {
      return true;
    }
  }

  return false;
}

export function evaluatePriorArtCheck({ title = '', body = '', changedFiles = [] } = {}) {
  const coreFiles = findCoreArchFiles(changedFiles);
  const titleRequires = NON_TRIVIAL_TITLE_RE.test(String(title ?? '').trim());
  const required = titleRequires || coreFiles.length > 0;

  if (!required) {
    return {
      ok: true,
      required: false,
      reasons: [],
      coreFiles: [],
    };
  }

  if (hasPriorArtSection(body)) {
    return {
      ok: true,
      required: true,
      reasons: [],
      coreFiles,
    };
  }

  const triggers = [];
  if (titleRequires) triggers.push(`PR title matches feat/refactor`);
  if (coreFiles.length > 0) {
    triggers.push(`touches core architecture files (${coreFiles.join(', ')})`);
  }

  return {
    ok: false,
    required: true,
    coreFiles,
    reasons: [
      `Prior art check failed: ${triggers.join(' and ')}. Add a "## Prior Art" section or "Prior art: N/A (<reason>)" line to the PR body.`,
    ],
  };
}

export function parseArgs(argv, env = process.env) {
  let rootDir = DEFAULT_ROOT;
  let prBodyFile = null;
  let prBody = env.PR_BODY ?? '';
  let title = env.PR_TITLE ?? '';
  const changedFiles = [];
  let hasChangedFilesFlag = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      rootDir = resolve(argv[++i] ?? '');
    } else if (arg === '--pr-body-file') {
      prBodyFile = resolve(argv[++i] ?? '');
    } else if (arg === '--pr-body') {
      prBody = argv[++i] ?? '';
    } else if (arg === '--title') {
      title = argv[++i] ?? '';
    } else if (arg === '--changed-files') {
      hasChangedFilesFlag = true;
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        changedFiles.push(argv[++i]);
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (prBodyFile) {
    prBody = readFileSync(prBodyFile, 'utf8');
  }

  return {
    rootDir,
    prBodyFile,
    prBody,
    title,
    changedFiles: normalizeChangedFiles(changedFiles),
    checkPrBody: Boolean(prBodyFile) || hasChangedFilesFlag || Boolean(env.PR_BODY),
  };
}

export function runArchDocSyncGate({
  rootDir = DEFAULT_ROOT,
  prBody = '',
  title = '',
  changedFiles = [],
  checkPrBody = false,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const indexResult = checkArchitectureDocIndex(rootDir);
  if (!indexResult.ok) {
    for (const msg of indexResult.errors) {
      error(`[arch-doc-sync-gate] FAIL: ${msg}`);
    }
    return { code: 1, ok: false, indexResult, priorArtResult: null };
  }
  log(
    `[arch-doc-sync-gate] index PASS (${indexResult.diskCount} docs/architecture/*.md files verified)`,
  );

  let priorArtResult = null;
  if (checkPrBody) {
    priorArtResult = evaluatePriorArtCheck({ title, body: prBody, changedFiles });
    if (!priorArtResult.ok) {
      for (const msg of priorArtResult.reasons) {
        error(`[arch-doc-sync-gate] FAIL: ${msg}`);
      }
      return { code: 1, ok: false, indexResult, priorArtResult };
    }
    log(
      `[arch-doc-sync-gate] prior-art PASS (${priorArtResult.required ? 'documented' : 'not required'})`,
    );
  }

  return { code: 0, ok: true, indexResult, priorArtResult };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const opts = parseArgs(process.argv.slice(2));
  const outcome = runArchDocSyncGate(opts);
  process.exit(outcome.code);
}
