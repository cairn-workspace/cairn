#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSourceForDuneViolations } from './dune-slot-ast.mjs';

export { analyzeSourceForDuneViolations } from './dune-slot-ast.mjs';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const RATCHET_REL = 'scripts/gates/dune-slot-ratchet.json';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  'test',
  'drizzle',
  '.git',
]);

export function validateRatchetConfig(config, nowIso) {
  const errors = [];
  if (!config || typeof config !== 'object') {
    return { ok: false, errors: ['invalid ratchet config object'] };
  }
  const exceptions = Array.isArray(config.exceptions) ? config.exceptions : [];
  if (typeof config.maxExceptions !== 'number' || config.maxExceptions < 0) {
    errors.push('ratchet config missing valid numeric maxExceptions');
  } else if (exceptions.length > config.maxExceptions) {
    errors.push(
      `monotonic ratchet violated: ${exceptions.length} exceptions > maxExceptions ${config.maxExceptions}`,
    );
  }
  const nowMs = Date.parse(`${nowIso}T00:00:00Z`);
  for (const item of exceptions) {
    const label = `${item.filePath ?? '<missing>'} (${item.rule ?? '<missing>'})`;
    if (typeof item.approvedRef !== 'string' || item.approvedRef.trim().length === 0) {
      errors.push(`${label}: missing approvedRef`);
    }
    if (typeof item.reason !== 'string' || item.reason.trim().length === 0) {
      errors.push(`${label}: missing reason`);
    }
    if (typeof item.expiresAt !== 'string' || !ISO_DATE_RE.test(item.expiresAt)) {
      errors.push(`${label}: invalid expiresAt ${String(item.expiresAt)}`);
    } else {
      const expMs = Date.parse(`${item.expiresAt}T23:59:59Z`);
      if (!Number.isFinite(expMs) || (Number.isFinite(nowMs) && expMs < nowMs)) {
        errors.push(`${label}: expired on ${item.expiresAt}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function listTsFiles(rootDir, subDir, out = []) {
  const abs = join(rootDir, subDir);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      listTsFiles(rootDir, join(subDir, entry.name), out);
    } else if (entry.isFile() && ['.ts', '.tsx', '.mts'].includes(extname(entry.name))) {
      if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.spec.ts')) continue;
      out.push(relative(rootDir, join(abs, entry.name)).replaceAll('\\', '/'));
    }
  }
  return out;
}

export function scanRepositoryDuneViolations(rootDir) {
  const files = [
    ...listTsFiles(rootDir, 'apps/server/src'),
    ...listTsFiles(rootDir, 'packages/oar-runtime/src'),
  ].sort();
  const findings = [];
  for (const relPath of files) {
    const source = readFileSync(join(rootDir, relPath), 'utf8');
    findings.push(...analyzeSourceForDuneViolations(relPath, source));
  }
  return findings;
}

export function runDuneSlotGate(rootDir = DEFAULT_ROOT, options = {}) {
  const nowIso = options.nowIso ?? new Date().toISOString().slice(0, 10);
  const ratchetPath = join(rootDir, RATCHET_REL);
  if (!existsSync(ratchetPath)) {
    return { ok: false, errors: [`missing ${RATCHET_REL}`], findings: [] };
  }
  const config = JSON.parse(readFileSync(ratchetPath, 'utf8'));
  const ratchetCheck = validateRatchetConfig(config, nowIso);
  const errors = [...ratchetCheck.errors];
  const allowed = new Set(
    (Array.isArray(config.exceptions) ? config.exceptions : []).map(
      (e) => `${e.rule}::${e.filePath}`,
    ),
  );
  const findings = scanRepositoryDuneViolations(rootDir);
  const seenKeys = new Set();
  for (const f of findings) {
    const key = `${f.rule}::${f.filePath}`;
    seenKeys.add(key);
    if (!allowed.has(key)) {
      errors.push(`un-allowlisted violation ${f.rule} in ${f.filePath}`);
    }
  }
  return { ok: errors.length === 0, errors, findings, uniqueViolationCount: seenKeys.size };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--write-ratchet')) {
    const findings = scanRepositoryDuneViolations(DEFAULT_ROOT);
    const seen = new Set();
    const exceptions = [];
    for (const f of findings) {
      const key = `${f.rule}::${f.filePath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      exceptions.push({
        rule: f.rule,
        filePath: f.filePath,
        approvedRef: 'baseline#8181',
        expiresAt: '2027-06-30',
        reason: 'pre-existing legacy path frozen by monotonic ratchet',
      });
    }
    exceptions.sort((a, b) => `${a.rule}::${a.filePath}`.localeCompare(`${b.rule}::${b.filePath}`));
    const payload = { maxExceptions: exceptions.length, exceptions };
    writeFileSync(join(DEFAULT_ROOT, RATCHET_REL), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(`[dune-slot-gate] wrote ${exceptions.length} frozen baseline exception(s)`);
    return;
  }
  const result = runDuneSlotGate(DEFAULT_ROOT);
  if (!result.ok) {
    for (const err of result.errors) console.error(`[dune-slot-gate] FAIL: ${err}`);
    console.error(
      `[dune-slot-gate] See AGENTS.md; re-run \`node scripts/gates/dune-slot-gate.mjs\``,
    );
    process.exit(1);
  }
  console.log(
    `[dune-slot-gate] ok (${result.uniqueViolationCount} frozen baseline exception(s), 0 new violations)`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
