#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GATES_DIR = path.resolve(import.meta.dirname);
const DEFAULT_REPO_ROOT = path.resolve(GATES_DIR, '../..');

export const AGENTS_MAX_LINES = 40;

const HELPER_LIBS = new Set([
  'dune-slot-ast.mjs',
  'generate-feature-map.mjs',
  'list-gate-invariants.mjs',
  'pull-request-texts.mjs',
]);

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.claude',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
]);

const DOC_PATH_RE =
  /(?:apps\/[A-Za-z0-9._/-]+\/AGENTS\.md|infra\/[A-Za-z0-9._/-]+\/AGENTS\.md|docs\/[A-Za-z0-9._/-]+\.md|ARCHITECTURE\.md|AGENTS\.md)/g;

const GATE_INVARIANT_RE = /export\s+const\s+GATE_INVARIANT\s*=\s*(['"`])([\s\S]*?)\1/;

function walkAgentsFiles(dir, repoRoot, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkAgentsFiles(path.join(dir, entry.name), repoRoot, out);
    } else if (entry.name === 'AGENTS.md') {
      out.push(path.relative(repoRoot, path.join(dir, entry.name)).replaceAll('\\', '/'));
    }
  }
  return out.sort();
}

export function checkAgentsPolicy(repoRoot = DEFAULT_REPO_ROOT) {
  const files = walkAgentsFiles(repoRoot, repoRoot);
  const subdirFiles = files.filter((f) => f !== 'AGENTS.md');
  const rootPath = path.join(repoRoot, 'AGENTS.md');
  const rootExists = existsSync(rootPath);
  const rootLines = rootExists
    ? readFileSync(rootPath, 'utf8')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .filter((_, i, arr) => i < arr.length - 1 || arr[i] !== '').length
    : 0;
  const errors = [];
  if (!rootExists) {
    errors.push('Missing root AGENTS.md.');
  }
  if (subdirFiles.length > 0) {
    errors.push(
      `Subdirectory AGENTS.md files must be removed and enforced via gate error messages: ${subdirFiles.join(', ')}`,
    );
  }
  if (rootExists && rootLines >= AGENTS_MAX_LINES) {
    errors.push(
      `Root AGENTS.md has ${rootLines} lines; must be strictly under ${AGENTS_MAX_LINES} lines (non-codeable collaboration and product policies only).`,
    );
  }
  return {
    ok: errors.length === 0,
    rootExists,
    rootLines,
    maxLines: AGENTS_MAX_LINES,
    subdirFiles,
    errors,
  };
}

function collectGateScripts(repoRoot) {
  const scripts = [];
  const dirs = ['scripts/gates', 'scripts/gates/architecture'];
  for (const relDir of dirs) {
    const absDir = path.join(repoRoot, relDir);
    if (!existsSync(absDir)) continue;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.mjs') || entry.name.endsWith('.test.mjs')) continue;
      if (relDir === 'scripts/gates' && HELPER_LIBS.has(entry.name)) continue;
      scripts.push({
        name: entry.name.replace(/\.mjs$/, ''),
        relPath: `${relDir}/${entry.name}`,
        absPath: path.join(absDir, entry.name),
      });
    }
  }
  return scripts.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function extractSummary(sourceText, fallbackName) {
  const explicit = GATE_INVARIANT_RE.exec(sourceText);
  if (explicit) return explicit[2].replace(/\s+/g, ' ').trim();
  const failLine = sourceText.match(/FAIL:\s*([^`'"\n]{10,160})/);
  if (failLine) return failLine[1].replace(/\$\{[^}]+\}/g, '<value>').trim();
  return `Enforces ${fallbackName} invariant.`;
}

export function listGateInvariants({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const scripts = collectGateScripts(repoRoot);
  return scripts.map(({ name, relPath, absPath }) => {
    const source = readFileSync(absPath, 'utf8');
    const docPointers = [...new Set(source.match(DOC_PATH_RE) ?? [])];
    return {
      name,
      path: relPath,
      summary: extractSummary(source, name),
      docPointers,
      remediation: `node ${relPath}`,
    };
  });
}

function formatTextReport(policy, gates) {
  const lines = [
    `AGENTS.md policy: rootLines=${policy.rootLines}/${policy.maxLines - 1}, subdirFiles=${policy.subdirFiles.length} (${policy.ok ? 'PASS' : 'FAIL'})`,
    `Discovered ${gates.length} gate invariant(s):`,
    '',
  ];
  for (const gate of gates) {
    const docs = gate.docPointers.length > 0 ? gate.docPointers.join(', ') : 'none';
    lines.push(`- ${gate.name}: ${gate.summary}`);
    lines.push(`  run: ${gate.remediation} | docs: ${docs}`);
  }
  return `${lines.join('\n')}\n`;
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));

if (isMain) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const checkMode = args.includes('--check');
  const policy = checkAgentsPolicy(DEFAULT_REPO_ROOT);
  const gates = listGateInvariants({ repoRoot: DEFAULT_REPO_ROOT });
  if (asJson) {
    process.stdout.write(
      `${JSON.stringify({ ok: policy.ok, agentsPolicy: policy, gates }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(formatTextReport(policy, gates));
  }
  if (checkMode && !policy.ok) {
    for (const err of policy.errors) {
      console.error(
        `[list-gate-invariants] FAIL: ${err} (see AGENTS.md; re-run \`node scripts/gates/list-gate-invariants.mjs --check\`)`,
      );
    }
    process.exit(1);
  }
}
