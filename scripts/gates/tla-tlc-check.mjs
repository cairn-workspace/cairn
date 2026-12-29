#!/usr/bin/env node
import { execFile } from 'node:child_process';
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
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const jarPath = await ensureTlaToolsJar(opts.jar, { download: opts.download });
  const checks = discoverTlaChecks(opts.dir);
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
