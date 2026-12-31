#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const TLA_TOOLS_VERSION = 'v1.7.4';
export const TLA_TOOLS_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_TOOLS_VERSION}/tla2tools.jar`;
export const TLA_TOOLS_SHA256 = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';

const VIOLATION_RE = /is violated|Temporal properties were violated/i;
const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_RUNTIME_REL_PREFIX = 'docs/tla/runtime/';
const STDLIB_TLA_MODULES = new Set([
  'Naturals',
  'Integers',
  'Reals',
  'Sequences',
  'FiniteSets',
  'Bags',
  'TLC',
  'Randomization',
  'Json',
  'IOUtils',
  'Toolbox',
]);

function normalizeRepoPath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function stripTlaComments(source) {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  let inLineComment = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }
    if (blockDepth > 0) {
      if (ch === '(' && next === '*') {
        blockDepth += 1;
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === '*' && next === ')') {
        blockDepth -= 1;
        out += '  ';
        i += 2;
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }
    if (ch === '\\' && next === '*') {
      inLineComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '(' && next === '*') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseTlaModuleDependencies(specText) {
  const cleaned = stripTlaComments(String(specText ?? ''));
  const deps = new Set();

  for (const match of cleaned.matchAll(
    /\bEXTENDS\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)/g,
  )) {
    for (const part of match[1].split(',')) {
      const mod = part.trim();
      if (mod && !STDLIB_TLA_MODULES.has(mod)) deps.add(mod);
    }
  }

  for (const match of cleaned.matchAll(/\b(?:LOCAL\s+)?INSTANCE\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const mod = match[1].trim();
    if (mod && !STDLIB_TLA_MODULES.has(mod)) deps.add(mod);
  }

  return [...deps].sort((a, b) => a.localeCompare(b));
}

export function buildReverseDependencyGraph(runtimeDir) {
  const entries = readdirSync(runtimeDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tla'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const reverse = new Map();
  for (const file of entries) {
    const spec = file.slice(0, -4);
    if (!reverse.has(spec)) reverse.set(spec, new Set());
    const text = readFileSync(join(runtimeDir, file), 'utf8');
    for (const dep of parseTlaModuleDependencies(text)) {
      let dependents = reverse.get(dep);
      if (!dependents) {
        dependents = new Set();
        reverse.set(dep, dependents);
      }
      dependents.add(spec);
    }
  }
  return reverse;
}

export function selectTlaChecks({
  runtimeDir,
  allChecks,
  changedFiles,
  full = false,
  runtimeRelPrefix = DEFAULT_RUNTIME_REL_PREFIX,
}) {
  const fullResult = (reason) => ({
    mode: 'full',
    reason,
    checks: allChecks,
    changedSpecs: [],
    closureSpecs: [],
  });

  if (full) return fullResult('full check requested');
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return fullResult('no changed files provided');
  }

  const normalizedPrefix = normalizeRepoPath(runtimeRelPrefix).replace(/\/*$/, '/');
  const knownSpecs = new Set(allChecks.map((check) => check.spec));
  const changedSpecs = new Set();

  for (const raw of changedFiles) {
    const rel = normalizeRepoPath(raw);
    if (!rel) continue;
    if (/^scripts\/gates\/tla-tlc-check\./.test(rel) || rel === '.github/workflows/ci.yml') {
      return fullResult(`harness or workflow changed: ${rel}`);
    }
    if (!rel.startsWith(normalizedPrefix)) continue;
    const file = rel.slice(normalizedPrefix.length);
    if (file.includes('/') || (!file.endsWith('.tla') && !file.endsWith('.cfg'))) {
      return fullResult(`non-spec file changed under ${normalizedPrefix}: ${rel}`);
    }
    const stem = file.slice(0, -4);
    const dot = stem.indexOf('.');
    const spec = file.endsWith('.tla') ? stem : dot === -1 ? stem : stem.slice(0, dot);
    if (!knownSpecs.has(spec)) {
      return fullResult(`deleted or unknown spec changed: ${rel}`);
    }
    changedSpecs.add(spec);
  }

  if (changedSpecs.size === 0) {
    return fullResult('no runtime spec files changed directly (e.g. non-runtime TLA change)');
  }

  const reverseGraph = buildReverseDependencyGraph(runtimeDir);
  const closure = new Set(changedSpecs);
  const queue = [...changedSpecs];
  while (queue.length > 0) {
    const current = queue.shift();
    const dependents = reverseGraph.get(current);
    if (!dependents) continue;
    for (const dep of dependents) {
      if (!closure.has(dep) && knownSpecs.has(dep)) {
        closure.add(dep);
        queue.push(dep);
      }
    }
  }

  const selected = allChecks.filter((check) => closure.has(check.spec));
  if (selected.length === 0) {
    return fullResult('incremental selection resolved to zero cfgs');
  }

  return {
    mode: 'incremental',
    reason: `changed specs: ${[...changedSpecs].sort().join(', ')}; closure size: ${closure.size}`,
    checks: selected,
    changedSpecs: [...changedSpecs].sort(),
    closureSpecs: [...closure].sort(),
  };
}

export function classifyTlcResult({ isMut, status, output = '' }) {
  if (!isMut) {
    if (status === 0) return { ok: true, reason: 'baseline passed' };
    return { ok: false, reason: `baseline failed with exit code ${status}` };
  }
  if ((status === 12 || status === 13) && VIOLATION_RE.test(output)) {
    return { ok: true, reason: `Mut negative control violated invariant (exit ${status})` };
  }
  if (status === 0) {
    return { ok: false, reason: 'Mut negative control unexpectedly passed (exit 0)' };
  }
  return {
    ok: false,
    reason: `Mut negative control exited ${status} without invariant/temporal violation (possible syntax or config error)`,
  };
}

export function discoverTlaChecks(runtimeDir) {
  const entries = readdirSync(runtimeDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const specs = new Set(entries.filter((name) => name.endsWith('.tla')).map((n) => n.slice(0, -4)));
  const cfgs = entries.filter((name) => name.endsWith('.cfg'));
  const checks = [];
  for (const cfg of cfgs) {
    const stem = cfg.slice(0, -4);
    const dot = stem.indexOf('.');
    const spec = dot === -1 ? stem : stem.slice(0, dot);
    if (!specs.has(spec)) {
      throw new Error(`Orphan cfg without matching .tla spec: ${cfg}`);
    }
    checks.push({ cfg, spec, stem, isMut: dot !== -1 });
  }
  return checks;
}

function sha256OfFile(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export async function ensureTlaToolsJar(jarPath, { download = false } = {}) {
  if (existsSync(jarPath)) {
    const actual = sha256OfFile(jarPath);
    if (actual !== TLA_TOOLS_SHA256) {
      throw new Error(
        `SHA-256 mismatch for ${jarPath}: expected ${TLA_TOOLS_SHA256}, got ${actual}`,
      );
    }
    return jarPath;
  }
  if (!download) {
    throw new Error(
      `Missing tla2tools.jar at ${jarPath} (pass --download to fetch ${TLA_TOOLS_VERSION})`,
    );
  }
  mkdirSync(dirname(jarPath), { recursive: true });
  const response = await fetch(TLA_TOOLS_URL, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`Failed to download ${TLA_TOOLS_URL}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== TLA_TOOLS_SHA256) {
    throw new Error(
      `SHA-256 mismatch for downloaded ${TLA_TOOLS_URL}: expected ${TLA_TOOLS_SHA256}, got ${actual}`,
    );
  }
  writeFileSync(jarPath, bytes);
  return jarPath;
}

async function runSingleCheck(check, { runtimeDir, jarPath, javaBin }) {
  const metaDir = mkdtempSync(join(tmpdir(), `tla-meta-${check.stem}-`));
  try {
    let status = 0;
    let output = '';
    try {
      const res = await execFileAsync(
        javaBin,
        [
          '-XX:+UseParallelGC',
          `-Djava.io.tmpdir=${metaDir}`,
          '-cp',
          jarPath,
          'tlc2.TLC',
          '-cleanup',
          '-deadlock',
          '-workers',
          '1',
          '-metadir',
          metaDir,
          '-config',
          check.cfg,
          `${check.spec}.tla`,
        ],
        { cwd: runtimeDir, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
      );
      output = `${res.stdout}\n${res.stderr}`;
    } catch (err) {
      status = typeof err.code === 'number' ? err.code : 1;
      output = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`;
    }
    const verdict = classifyTlcResult({ isMut: check.isMut, status, output });
    return { ...check, status, output, ...verdict };
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
  }
}

export function parseArgs(argv) {
  const opts = {
    dir: join(DEFAULT_ROOT, 'docs/tla/runtime'),
    jar: process.env.TLC_JAR || `/tmp/tla2tools-${TLA_TOOLS_VERSION}.jar`,
    java: process.env.JAVA_BIN || 'java',
    concurrency: 4,
    download: false,
    baseSha: '',
    changedEnv: '',
    full: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') opts.dir = resolve(argv[++i] ?? '');
    else if (arg === '--jar') opts.jar = resolve(argv[++i] ?? '');
    else if (arg === '--java') opts.java = argv[++i] ?? 'java';
    else if (arg === '--concurrency') {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --concurrency value: ${parsed}`);
      }
      opts.concurrency = parsed;
    } else if (arg === '--download') opts.download = true;
    else if (arg === '--base-sha') opts.baseSha = argv[++i] ?? '';
    else if (arg === '--changed-env') opts.changedEnv = argv[++i] ?? '';
    else if (arg === '--full') opts.full = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function readChangedFilesForSelection(opts) {
  if (opts.full) return { full: true, changedFiles: [] };
  if (opts.changedEnv) {
    const raw = process.env[opts.changedEnv] ?? '';
    return {
      full: false,
      changedFiles: raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    };
  }
  if (opts.baseSha) {
    try {
      const raw = execFileSync('git', ['diff', '--name-only', opts.baseSha, 'HEAD'], {
        cwd: DEFAULT_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return {
        full: false,
        changedFiles: raw
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      };
    } catch {
      return { full: true, changedFiles: [] };
    }
  }
  return { full: true, changedFiles: [] };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const jarPath = await ensureTlaToolsJar(opts.jar, { download: opts.download });
  const allChecks = discoverTlaChecks(opts.dir);
  const { full, changedFiles } = readChangedFilesForSelection(opts);
  const selection = selectTlaChecks({
    runtimeDir: opts.dir,
    allChecks,
    changedFiles,
    full,
  });
  const checks = selection.checks;
  console.log(
    `[tla-tlc-check] Mode=${selection.mode} (${selection.reason}; ${checks.length}/${allChecks.length} cfgs)`,
  );
  const start = Date.now();
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < checks.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await runSingleCheck(checks[idx], {
        runtimeDir: opts.dir,
        jarPath,
        javaBin: opts.java,
      });
    }
  };
  const workers = Array.from({ length: Math.min(opts.concurrency, checks.length) }, () => worker());
  await Promise.all(workers);

  const baselines = checks.filter((c) => !c.isMut).length;
  const muts = checks.length - baselines;
  const failed = results.filter((r) => !r.ok);
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(
    `[tla-tlc-check] Checked ${checks.length} cfgs (${baselines} baselines, ${muts} Mut controls) in ${elapsed}s`,
  );
  if (failed.length > 0) {
    for (const item of failed) {
      console.error(`[tla-tlc-check] FAIL ${item.cfg}: ${item.reason}`);
      console.error(item.output.slice(-800));
    }
    console.error(
      `[tla-tlc-check] See docs/ops/verification-3-layer.md; re-run \`node scripts/gates/tla-tlc-check.mjs\``,
    );
    process.exit(1);
  }
  console.log(`[tla-tlc-check] PASS (${checks.length}/${checks.length})`);
}

const isEntrypoint =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[tla-tlc-check] ERROR: ${err.message}`);
    process.exit(1);
  });
}
