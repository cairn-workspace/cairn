#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');

const TARGET_DIRS = ['apps/nsh/src/i18n', 'site/src/content'];
const TARGET_FILES = [
  'docs/deploy/tailscale-mobile.md',
  'docs/deploy/self-hosted-vps.md',
  'README.md',
  'README.zh.md',
];
const SCANNED_EXTENSIONS = new Set(['.ts', '.md', '.mdx']);
const RETIRED_NOTE_RE = /\b(?:retired|removed|deprecated|legacy)\b|已下线|已移除/i;
const TASK_WEB_APP_RE = /\b(?:task\s+built|task\s+made|a\s+task\s+created)\b|taskApp\.kind/i;

const RULES = [
  {
    id: 'cairn-web-app',
    pattern:
      /\b(?:cairn\s+web\s+app|mobile\s+web\s+app|responsive\s+web\s+app|mobile\s+web\s+access|web\s+workstation|tailscale\s+web|desktop\s+app[^.\n|]{0,40}\bweb\s+app)\b/i,
    message: 'offers the retired Cairn web app',
  },
  {
    id: 'cairn-web-ui',
    pattern: /\bweb\s+ui\b/i,
    message: 'references the retired Cairn web UI',
  },
  {
    id: 'cairn-web-url',
    pattern: /(?:https?:\/\/[^\s`'"]+|with\s+`?|[`'"(])\/app(?:\/usage|#pair|\b)(?!\.[a-z])/i,
    message: 'points users to the retired /app web client route',
  },
  {
    id: 'cairn-web-pwa',
    pattern: /\b(?:tailscale\s+pwa|pwa\/tailscale)\b/i,
    message: 'describes Cairn as a retired Tailscale PWA',
  },
  {
    id: 'cairn-browser-client',
    pattern:
      /\b(?:open(?:ing)?\s+cairn\s+in\s+a\s+browser|open\s+cairn\s+\*{0,2}at\s+that\s+https\s+address|not\s+a\s+safari\s+tab)\b|不是\s*Safari\s*标签页|在手机浏览器打开/i,
    message: 'instructs opening Cairn in a browser',
  },
  {
    id: 'cairn-web-client-copy',
    pattern: /\b(?:web\s+archive|web\s+client)\b|网页端|网页版/i,
    message: 'refers to the retired web client',
  },
];

function collectFiles(rootDir) {
  const results = [];
  for (const relFile of TARGET_FILES) {
    const abs = resolve(rootDir, relFile);
    if (existsSync(abs)) results.push(relFile);
  }
  const walk = (absDir) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const full = join(absDir, entry.name);
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (entry.name === 'architecture') continue;
        walk(full);
        continue;
      }
      const extMatch = /\.[^.]+$/.exec(entry.name);
      if (extMatch && SCANNED_EXTENSIONS.has(extMatch[0])) {
        results.push(rel);
      }
    }
  };
  for (const relDir of TARGET_DIRS) {
    walk(resolve(rootDir, relDir));
  }
  return results.sort();
}

export function scanTextForRetiredWebClient(filePath, content) {
  const violations = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (RETIRED_NOTE_RE.test(line) || TASK_WEB_APP_RE.test(line)) continue;
    for (const rule of RULES) {
      const match = rule.pattern.exec(line);
      if (match) {
        violations.push({
          file: filePath,
          line: i + 1,
          rule: rule.id,
          match: match[0],
          message: rule.message,
        });
      }
    }
  }
  return violations;
}

export function runNoRetiredWebClientGate(rootDir = DEFAULT_ROOT) {
  const files = collectFiles(rootDir);
  const violations = [];
  for (const relPath of files) {
    const content = readFileSync(resolve(rootDir, relPath), 'utf8');
    violations.push(...scanTextForRetiredWebClient(relPath, content));
  }
  return {
    ok: violations.length === 0,
    checkedFiles: files.length,
    violations,
  };
}

function main() {
  const result = runNoRetiredWebClientGate(DEFAULT_ROOT);
  if (result.ok) {
    console.log(
      `[no-retired-web-client-gate] PASS (${result.checkedFiles} files checked, 0 violations)`,
    );
    return;
  }
  console.error(
    `[no-retired-web-client-gate] FAIL (${result.violations.length} violations across ${result.checkedFiles} files):`,
  );
  for (const v of result.violations) {
    console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message} (${JSON.stringify(v.match)})`);
  }
  process.exit(1);
}

const isEntrypoint =
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isEntrypoint) {
  main();
}
