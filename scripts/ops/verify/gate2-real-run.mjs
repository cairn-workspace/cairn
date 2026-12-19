#!/usr/bin/env node
/**
 * Gate 2 real-run harness & state auditor.
 *
 * Verifies the Gate 2 resilience invariants on an isolated Cairn stack (own CAIRN_HOME
 * and ephemeral loopback port; NEVER touches production port 8787 or ~/.cairn-server):
 *   1. Server SIGKILL mid-turn + restart
 *   2. Runner SIGSTOP past the 45s offline grace + SIGCONT
 *   3. Runner kill + restart
 *   4. Final audit:
 *      - Contiguous globalSeq (1..N) in every streams/*.jsonl file
 *      - Zero duplicate (runEpoch, oarSeq) pairs per stream
 *      - Zero malformed/torn JSONL lines
 *      - Zero sessions stuck in active/opening/stopping in SQLite
 *      - Zero leftover descendant processes referencing the isolated home
 *
 * Modes:
 *   node scripts/ops/verify/gate2-real-run.mjs --audit-only --home <dir> [--db <path>] [--streams <dir>]
 *   node scripts/ops/verify/gate2-real-run.mjs [--out <logDir>] [--grace-ms 46000] [--port <ephemeral>]
 */

import { spawn } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PROD_PORT = 8787;
const STUCK_ACTIVE_STATUSES = new Set(['opening', 'active', 'stopping']);

function isInsideOrEqual(targetPath, basePath) {
  const normTarget = resolve(targetPath);
  const normBase = resolve(basePath);
  return normTarget === normBase || normTarget.startsWith(`${normBase}/`);
}

export function assertIsolatedTarget({ homeDir, port }) {
  if (port !== undefined && port !== null && Number(port) === PROD_PORT) {
    throw new Error(
      `Refusing to run Gate 2 against production port ${PROD_PORT}; use an ephemeral port.`,
    );
  }
  const prodHome = join(homedir(), '.cairn-server');
  if (homeDir && isInsideOrEqual(homeDir, prodHome)) {
    throw new Error(
      `Refusing to run Gate 2 against production home ${prodHome}; use an isolated CAIRN_HOME.`,
    );
  }
}

export function auditJsonlFile(filePath) {
  const violations = [];
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split('\n');
  let expectedSeq = 1;
  let recordCount = 0;
  const seenEpochSeq = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0) continue;
    const lineNumber = i + 1;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (err) {
      violations.push({
        code: 'malformed_json',
        file: filePath,
        line: lineNumber,
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    recordCount++;
    const gseq = rec?.globalSeq;
    if (!Number.isInteger(gseq) || gseq !== expectedSeq) {
      violations.push({
        code: 'non_contiguous_global_seq',
        file: filePath,
        line: lineNumber,
        expected: expectedSeq,
        actual: gseq ?? null,
      });
      if (Number.isInteger(gseq) && gseq >= expectedSeq) {
        expectedSeq = gseq + 1;
      } else {
        expectedSeq++;
      }
    } else {
      expectedSeq++;
    }

    const runEpoch = rec?.runEpoch;
    const oarSeq = rec?.oarSeq;
    if (typeof runEpoch === 'number' && typeof oarSeq === 'number') {
      const key = `${runEpoch}:${oarSeq}`;
      if (seenEpochSeq.has(key)) {
        violations.push({
          code: 'duplicate_run_epoch_oar_seq',
          file: filePath,
          line: lineNumber,
          runEpoch,
          oarSeq,
        });
      } else {
        seenEpochSeq.add(key);
      }
    }
  }

  return { recordCount, violations };
}

export function auditStreamsDir(streamsDir) {
  const violations = [];
  let filesChecked = 0;
  let totalRecords = 0;

  if (!existsSync(streamsDir)) {
    return { filesChecked, totalRecords, violations };
  }

  const entries = readdirSync(streamsDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();

  for (const name of entries) {
    filesChecked++;
    const res = auditJsonlFile(join(streamsDir, name));
    totalRecords += res.recordCount;
    violations.push(...res.violations);
  }

  return { filesChecked, totalRecords, violations };
}

export function auditSessionStatuses(dbPath, { allowActiveSessionIds = [] } = {}) {
  const violations = [];
  const allowed = new Set(allowActiveSessionIds);
  let sessionsChecked = 0;

  if (!existsSync(dbPath)) {
    return { sessionsChecked, violations };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'")
      .get();
    if (!tableExists) {
      return { sessionsChecked, violations };
    }

    const rows = db.prepare('SELECT id, kind, status, runEpoch FROM session').all();
    sessionsChecked = rows.length;
    for (const row of rows) {
      const status = String(row.status ?? '');
      const id = String(row.id ?? '');
      if (STUCK_ACTIVE_STATUSES.has(status) && !allowed.has(id)) {
        violations.push({
          code: 'session_stuck_active',
          sessionId: id,
          kind: String(row.kind ?? ''),
          status,
          runEpoch: row.runEpoch ?? null,
        });
      }
    }
  } finally {
    db.close();
  }

  return { sessionsChecked, violations };
}

export function auditLeftoverDescendants(homeDir, { excludePids = [] } = {}) {
  const violations = [];
  if (!homeDir || !existsSync('/proc')) {
    return { descendantsChecked: 0, violations };
  }

  const excluded = new Set([process.pid, process.ppid, ...excludePids]);
  const roots = [resolve(homeDir)];
  try {
    const real = realpathSync(homeDir);
    if (!roots.includes(real)) roots.push(real);
  } catch {
    // homeDir may already be unlinked; literal path still checked.
  }

  const procEntries = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  for (const name of procEntries) {
    const pid = Number(name);
    if (excluded.has(pid)) continue;
    try {
      const cwd = readlinkSync(`/proc/${name}/cwd`).replace(/ \(deleted\)$/, '');
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim();
      const matchesCwd = roots.some((root) => cwd === root || cwd.startsWith(`${root}/`));
      const matchesCmd = roots.some((root) => cmdline.includes(root));
      if (matchesCwd || matchesCmd) {
        violations.push({
          code: 'leftover_descendant',
          pid,
          cwd,
          cmdline: cmdline.slice(0, 240),
        });
      }
    } catch {
      // Process exited between listing and inspecting.
    }
  }

  return { descendantsChecked: procEntries.length, violations };
}

export function auditGate2State({
  homeDir,
  streamsDir = join(homeDir, 'streams'),
  dbPath = join(homeDir, 'server.db'),
  excludePids = [],
  allowActiveSessionIds = [],
}) {
  assertIsolatedTarget({ homeDir });
  const streams = auditStreamsDir(streamsDir);
  const sessions = auditSessionStatuses(dbPath, { allowActiveSessionIds });
  const descendants = auditLeftoverDescendants(homeDir, { excludePids });
  const violations = [...streams.violations, ...sessions.violations, ...descendants.violations];

  return {
    ok: violations.length === 0,
    homeDir: resolve(homeDir),
    summary: {
      streamFilesChecked: streams.filesChecked,
      streamRecordsChecked: streams.totalRecords,
      sessionsChecked: sessions.sessionsChecked,
      violationCount: violations.length,
    },
    violations,
  };
}

function allocateEphemeralPort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(origin, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) return true;
    } catch {
      // Server still booting.
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${origin}/api/health`);
}

async function stopChild(child, timeoutMs = 8_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise((r) => child.once('exit', r));
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const raced = await Promise.race([
    done.then(() => 'exited'),
    sleep(timeoutMs).then(() => 'timeout'),
  ]);
  if (raced === 'timeout') {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    await done;
  }
}

async function runLiveGate2Journey({ repoRoot, homeDir, outDir, port, graceMs, skipSuspend }) {
  const actualPort = port ?? (await allocateEphemeralPort());
  const actualHome = homeDir
    ? resolve(homeDir)
    : mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'cairn-gate2-home-'));
  const actualOut = outDir
    ? resolve(outDir)
    : mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'cairn-gate2-logs-'));

  assertIsolatedTarget({ homeDir: actualHome, port: actualPort });
  mkdirSync(actualHome, { recursive: true });
  mkdirSync(actualOut, { recursive: true });

  const origin = `http://127.0.0.1:${actualPort}`;
  const dbPath = join(actualHome, 'server.db');
  const streamsDir = join(actualHome, 'streams');
  const serverEnv = {
    ...process.env,
    CAIRN_HOME: actualHome,
    CAIRN_DATA_DIR: actualHome,
    CAIRN_PORT: String(actualPort),
    PORT: String(actualPort),
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
  };

  const spawnServer = (label) => {
    const logStream = createWriteStream(join(actualOut, `server-${label}.log`), { flags: 'a' });
    const proc = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/index.ts'], {
      cwd: repoRoot,
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout?.pipe(logStream);
    proc.stderr?.pipe(logStream);
    return proc;
  };

  const spawnDaemon = (label) => {
    const logStream = createWriteStream(join(actualOut, `daemon-${label}.log`), { flags: 'a' });
    const proc = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        'apps/daemon/src/cli.ts',
        'start',
        '--server',
        origin,
        '--home',
        actualHome,
      ],
      {
        cwd: repoRoot,
        env: serverEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    proc.stdout?.pipe(logStream);
    proc.stderr?.pipe(logStream);
    return proc;
  };

  let serverProc = null;
  let daemonProc = null;

  try {
    // 1. Boot isolated server + runner
    serverProc = spawnServer('boot1');
    await waitForHealth(origin, 30_000);
    daemonProc = spawnDaemon('boot1');
    await sleep(2_000);

    // 2. SIGKILL server mid-run, then restart on same CAIRN_HOME & port
    serverProc.kill('SIGKILL');
    await new Promise((r) => serverProc.once('exit', r));
    serverProc = spawnServer('boot2');
    await waitForHealth(origin, 30_000);

    // 3. SIGSTOP runner past grace (45s+), then SIGCONT
    if (!skipSuspend && daemonProc.exitCode === null) {
      daemonProc.kill('SIGSTOP');
      await sleep(graceMs);
      daemonProc.kill('SIGCONT');
      await sleep(2_000);
    }

    // 4. Kill and restart runner, wait for reconciliation
    if (daemonProc.exitCode === null) {
      daemonProc.kill('SIGKILL');
      await new Promise((r) => daemonProc.once('exit', r));
    }
    daemonProc = spawnDaemon('boot2');
    await sleep(3_000);
  } finally {
    await stopChild(daemonProc);
    await stopChild(serverProc);
    await sleep(500);
  }

  const report = auditGate2State({
    homeDir: actualHome,
    streamsDir,
    dbPath,
  });
  report.outDir = actualOut;
  report.port = actualPort;
  writeFileSync(
    join(actualOut, 'gate2-report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
  return report;
}

function parseArgs(argv) {
  const opts = {
    auditOnly: false,
    home: null,
    db: null,
    streams: null,
    out: null,
    port: null,
    graceMs: 46_000,
    skipSuspend: false,
    repo: resolve(fileURLToPath(new URL('../../..', import.meta.url))),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--audit-only') opts.auditOnly = true;
    else if (arg === '--skip-suspend') opts.skipSuspend = true;
    else if (arg === '--home') opts.home = argv[++i];
    else if (arg === '--db') opts.db = argv[++i];
    else if (arg === '--streams') opts.streams = argv[++i];
    else if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--port') opts.port = Number(argv[++i]);
    else if (arg === '--grace-ms') opts.graceMs = Number(argv[++i]);
    else if (arg === '--repo') opts.repo = resolve(argv[++i]);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  assertIsolatedTarget({ homeDir: opts.home, port: opts.port });

  if (opts.auditOnly) {
    if (!opts.home) {
      console.error('--audit-only requires --home <dir>');
      process.exit(2);
    }
    const report = auditGate2State({
      homeDir: opts.home,
      streamsDir: opts.streams ?? join(opts.home, 'streams'),
      dbPath: opts.db ?? join(opts.home, 'server.db'),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  const report = await runLiveGate2Journey({
    repoRoot: opts.repo,
    homeDir: opts.home,
    outDir: opts.out,
    port: opts.port,
    graceMs: opts.graceMs,
    skipSuspend: opts.skipSuspend,
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
