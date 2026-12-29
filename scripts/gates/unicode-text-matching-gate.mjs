import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_ROOTS = ['packages', 'apps/server/src', 'apps/daemon/src'];
const SOURCE_EXT_RE = /\.(?:ts|tsx|js|mjs)$/;
const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__fixtures__|tests?)\/|\.(?:test|spec)\.(?:ts|tsx|js|mjs)$/;
const ASCII_TEXT_REGEX_RE = /\/(?:\[\^?(?:a-zA-Z0-9|A-Za-z0-9|a-z0-9|A-Z0-9)\]\+?)\/[a-z]*/g;

export const ALLOWLISTED_IDENTIFIER_FILES = new Map([
  ['apps/server/src/config.ts', 'env and config identifiers'],
  ['apps/server/src/services/integrations/mcp-paste-parser.ts', 'MCP identifier parsing'],
  [
    'apps/server/src/services/integrations/mcp-paste-normalize.ts',
    'MCP slug and secret env identifier normalization',
  ],
  ['apps/server/src/services/conversations/visual-page-text.ts', 'HTML entity and markup tokens'],
  ['apps/server/src/services/providers/oauth.ts', 'OAuth tokens and schemes'],
  ['apps/server/src/services/machines/manual-shell-gateway.ts', 'shell gateway identifiers'],
  ['apps/server/src/lib/local-source.ts', 'local source path slugs'],
  ['apps/server/src/services/memory/memory-file-layout.ts', 'memory filename slugs'],
  ['apps/server/src/services/machines/browser-screen.ts', 'browser screen identifiers'],
  ['apps/server/src/services/integrations/composio.ts', 'Composio slug identifiers'],
  ['apps/server/src/services/providers/upstream-models.ts', 'upstream model IDs'],
  ['apps/server/src/services/tasks/retry-parking.ts', 'retry parking keys'],
  ['apps/server/src/services/oar/oar-control-plane-hooks.ts', 'hook identifiers'],
  ['apps/server/src/services/oar/oar-pi-agent-dir.ts', 'agent directory filenames'],
  ['apps/daemon/src/pty/pty-session-manager.ts', 'PTY session identifiers'],
  ['apps/daemon/src/runtime/oar/helper-crew.ts', 'helper crew identifiers'],
  ['packages/shared/src/repo-ref.ts', 'git repo refs'],
  ['packages/shared/src/antigravity-login-url.ts', 'login URL parsing'],
  ['packages/shared/src/commit-identity.ts', 'git commit identities'],
  ['packages/shared/src/node/credential-profile.ts', 'credential profile filenames'],
  ['packages/shared/src/protocol/workspace-file.ts', 'workspace file tokens'],
  ['packages/shared/src/node/genai-conventions.ts', 'OTel and GenAI env names'],
  ['packages/shared/src/records/mcp-connector.ts', 'MCP connector slugs'],
  ['packages/shared/src/attachment-token.ts', 'attachment tokens'],
  ['packages/shared/src/records/machine-capabilities.ts', 'machine capability keys'],
  ['packages/shared/src/records/composio.ts', 'Composio record slugs'],
  ['packages/shared/src/skill-inject.ts', 'skill slug identifiers'],
]);

function normalizeRelPath(filePath) {
  return filePath.replace(/\\/g, '/');
}

export function isScannedSourceFile(filePath) {
  const rel = normalizeRelPath(filePath);
  const inRoot = SCAN_ROOTS.some((root) => rel.startsWith(`${root}/`));
  if (!inRoot) return false;
  if (!SOURCE_EXT_RE.test(rel)) return false;
  return !TEST_PATH_RE.test(rel);
}

export function findAsciiTextMatchingViolations(
  filePath,
  content,
  allowlist = ALLOWLISTED_IDENTIFIER_FILES,
) {
  const rel = normalizeRelPath(filePath);
  if (allowlist.has(rel)) return [];

  const violations = [];
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    for (const match of line.matchAll(ASCII_TEXT_REGEX_RE)) {
      violations.push({
        filePath: rel,
        line: idx + 1,
        pattern: match[0],
        snippet: trimmed,
      });
    }
  }

  return violations;
}

export function listTrackedCandidateFiles(rootDir) {
  const output = execFileSync('git', ['ls-files', '--', ...SCAN_ROOTS], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  return output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isScannedSourceFile(entry));
}

export function runUnicodeTextMatchingGate(rootDir = process.cwd()) {
  const files = listTrackedCandidateFiles(rootDir);
  const violations = [];

  for (const rel of files) {
    const absPath = path.join(rootDir, rel);
    const content = readFileSync(absPath, 'utf8');
    violations.push(...findAsciiTextMatchingViolations(rel, content));
  }

  return {
    scannedCount: files.length,
    violations,
  };
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const { scannedCount, violations } = runUnicodeTextMatchingGate();
  if (violations.length > 0) {
    console.error(
      `unicode-text-matching-gate failed: ${violations.length} ASCII-only text regex violation(s) found.`,
    );
    for (const violation of violations) {
      console.error(
        `  ${violation.filePath}:${violation.line} matched ${violation.pattern} -> ${violation.snippet}`,
      );
    }
    console.error(
      'Use Unicode-aware patterns (e.g. /[\\p{L}\\p{N}]/u) or add audited identifier-only files to ALLOWLISTED_IDENTIFIER_FILES.',
    );
    console.error(
      `[unicode-text-matching-gate] See AGENTS.md; re-run \`node scripts/gates/unicode-text-matching-gate.mjs\``,
    );
    process.exit(1);
  }
  console.log(`unicode-text-matching-gate passed (${scannedCount} files scanned).`);
}
