import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./gate2-real-run.mjs', import.meta.url));

const tempDirs = [];
const spawnedChildren = [];

function makeTempHome(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'streams'), { recursive: true });
  return dir;
}

function createFixtureDb(dbPath, rows = []) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'worker',
      status TEXT NOT NULL,
      runEpoch INTEGER NOT NULL DEFAULT 1,
      nextGlobalSeq INTEGER NOT NULL DEFAULT 1
    );
  `);
  const insert = db.prepare(
    'INSERT INTO session (id, kind, status, runEpoch, nextGlobalSeq) VALUES (?, ?, ?, ?, ?)',
  );
  for (const row of rows) {
    insert.run(row.id, row.kind ?? 'worker', row.status, row.runEpoch ?? 1, row.nextGlobalSeq ?? 1);
  }
  db.close();
}

function writeJsonl(filePath, records) {
  const content = `${records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`;
  writeFileSync(filePath, content, 'utf8');
}

function runAudit(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  let json = null;
  if (res.stdout?.trim()) {
    try {
      json = JSON.parse(res.stdout.trim());
    } catch {
      // Leave json null if script printed non-JSON error output.
    }
  }
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', json };
}

afterEach(() => {
  for (const child of spawnedChildren.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('gate2-real-run audit CLI', () => {
  test('exits 0 when JSONL is contiguous, (runEpoch, oarSeq) is unique, sessions are terminal, and zero descendants exist', () => {
    const home = makeTempHome('gate2-clean-');
    const dbPath = join(home, 'server.db');
    createFixtureDb(dbPath, [{ id: 'sess-1', status: 'completed', runEpoch: 2, nextGlobalSeq: 5 }]);
    writeJsonl(join(home, 'streams', 'sess-1.jsonl'), [
      { v: 1, sessionId: 'sess-1', globalSeq: 1, runEpoch: 1, oarSeq: 0, kind: 'assistant' },
      { v: 1, sessionId: 'sess-1', globalSeq: 2, runEpoch: 1, oarSeq: 1, kind: 'assistant' },
      { v: 1, sessionId: 'sess-1', globalSeq: 3, runEpoch: 2, oarSeq: 0, kind: 'assistant' },
      { v: 1, sessionId: 'sess-1', globalSeq: 4, runEpoch: 2, oarSeq: 1, kind: 'terminal' },
    ]);

    const res = runAudit(['--audit-only', '--home', home]);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.equal(res.json?.ok, true);
    assert.deepEqual(res.json?.violations, []);
  });

  test('exits nonzero on non-contiguous globalSeq', () => {
    const home = makeTempHome('gate2-gap-');
    const dbPath = join(home, 'server.db');
    createFixtureDb(dbPath, [
      { id: 'sess-gap', status: 'completed', runEpoch: 1, nextGlobalSeq: 4 },
    ]);
    writeJsonl(join(home, 'streams', 'sess-gap.jsonl'), [
      { v: 1, sessionId: 'sess-gap', globalSeq: 1, runEpoch: 1, oarSeq: 0, kind: 'assistant' },
      { v: 1, sessionId: 'sess-gap', globalSeq: 3, runEpoch: 1, oarSeq: 1, kind: 'assistant' },
    ]);

    const res = runAudit(['--audit-only', '--home', home]);
    assert.notEqual(res.status, 0);
    assert.equal(res.json?.ok, false);
    assert.ok(
      res.json?.violations?.some((v) => v.code === 'non_contiguous_global_seq'),
      `expected non_contiguous_global_seq in ${JSON.stringify(res.json)}`,
    );
  });

  test('exits nonzero on duplicate (runEpoch, oarSeq)', () => {
    const home = makeTempHome('gate2-dup-');
    const dbPath = join(home, 'server.db');
    createFixtureDb(dbPath, [
      { id: 'sess-dup', status: 'completed', runEpoch: 1, nextGlobalSeq: 3 },
    ]);
    writeJsonl(join(home, 'streams', 'sess-dup.jsonl'), [
      { v: 1, sessionId: 'sess-dup', globalSeq: 1, runEpoch: 1, oarSeq: 0, kind: 'assistant' },
      { v: 1, sessionId: 'sess-dup', globalSeq: 2, runEpoch: 1, oarSeq: 0, kind: 'assistant' },
    ]);

    const res = runAudit(['--audit-only', '--home', home]);
    assert.notEqual(res.status, 0);
    assert.equal(res.json?.ok, false);
    assert.ok(
      res.json?.violations?.some((v) => v.code === 'duplicate_run_epoch_oar_seq'),
      `expected duplicate_run_epoch_oar_seq in ${JSON.stringify(res.json)}`,
    );
  });

  test('exits nonzero on torn/malformed JSONL line', () => {
    const home = makeTempHome('gate2-torn-');
    const dbPath = join(home, 'server.db');
    createFixtureDb(dbPath, [
      { id: 'sess-torn', status: 'completed', runEpoch: 1, nextGlobalSeq: 2 },
    ]);
    writeJsonl(join(home, 'streams', 'sess-torn.jsonl'), [
      { v: 1, sessionId: 'sess-torn', globalSeq: 1, runEpoch: 1, oarSeq: 0, kind: 'assistant' },
      '{"v":1,"sessionId":"sess-torn","globalSeq":2,"runEpoch":1',
    ]);

    const res = runAudit(['--audit-only', '--home', home]);
    assert.notEqual(res.status, 0);
    assert.equal(res.json?.ok, false);
    assert.ok(
      res.json?.violations?.some((v) => v.code === 'malformed_json'),
      `expected malformed_json in ${JSON.stringify(res.json)}`,
    );
  });

  test('exits nonzero when a session is stuck active after runner restart', () => {
    const home = makeTempHome('gate2-stuck-');
    const dbPath = join(home, 'server.db');
    createFixtureDb(dbPath, [
      { id: 'sess-stuck', status: 'active', runEpoch: 1, nextGlobalSeq: 2 },
    ]);
    writeJsonl(join(home, 'streams', 'sess-stuck.jsonl'), [
      { v: 1, sessionId: 'sess-stuck', globalSeq: 1, runEpoch: 1, oarSeq: 0, kind: 'assistant' },
    ]);

    const res = runAudit(['--audit-only', '--home', home]);
    assert.notEqual(res.status, 0);
    assert.equal(res.json?.ok, false);
    assert.ok(
      res.json?.violations?.some((v) => v.code === 'session_stuck_active'),
      `expected session_stuck_active in ${JSON.stringify(res.json)}`,
    );
  });

  test('exits nonzero when a leftover descendant process still runs under the isolated home', () => {
    const home = makeTempHome('gate2-orphan-');
    const dbPath = join(home, 'server.db');
    createFixtureDb(dbPath, [
      { id: 'sess-ok', status: 'completed', runEpoch: 1, nextGlobalSeq: 2 },
    ]);
    writeJsonl(join(home, 'streams', 'sess-ok.jsonl'), [
      { v: 1, sessionId: 'sess-ok', globalSeq: 1, runEpoch: 1, oarSeq: 0, kind: 'assistant' },
    ]);

    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: home,
      stdio: 'ignore',
    });
    spawnedChildren.push(orphan);

    const resBefore = runAudit(['--audit-only', '--home', home]);
    assert.notEqual(resBefore.status, 0);
    assert.equal(resBefore.json?.ok, false);
    assert.ok(
      resBefore.json?.violations?.some((v) => v.code === 'leftover_descendant'),
      `expected leftover_descendant in ${JSON.stringify(resBefore.json)}`,
    );

    orphan.kill('SIGKILL');
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 150)']);

    const resAfter = runAudit(['--audit-only', '--home', home]);
    assert.equal(resAfter.status, 0, `expected exit 0 after cleanup: ${resAfter.stdout}`);
    assert.equal(resAfter.json?.ok, true);
  });

  test('refuses production port 8787 or production home ~/.cairn-server', () => {
    const resPort = runAudit(['--port', '8787']);
    assert.notEqual(resPort.status, 0);
    assert.match(resPort.stderr, /8787|production/i);

    const resHome = runAudit(['--audit-only', '--home', join(homedir(), '.cairn-server')]);
    assert.notEqual(resHome.status, 0);
    assert.match(resHome.stderr, /cairn-server|production/i);
  });
});
