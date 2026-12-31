import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..');
export const ALLOWED_MARKDOWN_FILE = 'apps/nsh/src/ui/markdown.tsx';

const RAW_TEXTVIEW_JSX_RE = /<TextView(?=\s|>|\/|$)/g;

function walkFiles(dirPath, out) {
  if (!existsSync(dirPath)) return;
  for (const entry of readdirSync(dirPath).sort()) {
    const fullPath = join(dirPath, entry);
    if (statSync(fullPath).isDirectory()) {
      walkFiles(fullPath, out);
    } else if (
      (entry.endsWith('.ts') || entry.endsWith('.tsx')) &&
      !entry.endsWith('.test.ts') &&
      !entry.endsWith('.test.tsx')
    ) {
      out.push(fullPath);
    }
  }
}

export function scanNshMarkdownSingleSource(repoRoot = DEFAULT_REPO_ROOT) {
  const files = [];
  walkFiles(join(repoRoot, 'apps/nsh/src'), files);
  const violations = [];
  for (const fullPath of files) {
    const relPath = relative(repoRoot, fullPath).replaceAll('\\', '/');
    if (relPath === ALLOWED_MARKDOWN_FILE) continue;
    const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const matches = lines[i].match(RAW_TEXTVIEW_JSX_RE);
      if (matches) {
        violations.push({
          file: relPath,
          line: i + 1,
          snippet: lines[i].trim(),
        });
      }
    }
  }
  return { violations };
}

export function checkNshMarkdownSingleSource(repoRoot = DEFAULT_REPO_ROOT) {
  const { violations } = scanNshMarkdownSingleSource(repoRoot);
  if (violations.length === 0) {
    return {
      ok: true,
      violations,
      message:
        '[nsh-markdown-single-source-gate] PASS (0 raw <TextView> usages outside apps/nsh/src/ui/markdown.tsx)',
    };
  }
  const details = violations.map((v) => `  - ${v.file}:${v.line}: ${v.snippet}`).join('\n');
  return {
    ok: false,
    violations,
    message: `[nsh-markdown-single-source-gate] FAIL (${violations.length} raw <TextView> usage(s) outside ${ALLOWED_MARKDOWN_FILE}; use MarkdownBody instead):\n${details}`,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkNshMarkdownSingleSource();
  console.log(result.message);
  if (!result.ok) {
    console.error(
      `[nsh-markdown-single-source-gate] Render markdown exclusively through the shared markdown renderer under apps/nsh/src/ui/ instead of adding a parallel parser or renderer (see AGENTS.md; re-run \`node scripts/gates/nsh-markdown-single-source-gate.mjs\`).`,
    );
    process.exit(1);
  }
}
