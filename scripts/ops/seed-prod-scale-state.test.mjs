import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveVerifyStackRunDir, seedProdScaleState } from './prod-scale-seed-lib.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const requireFromServer = createRequire(path.join(REPO_ROOT, 'apps', 'server', 'package.json'));
const Database = requireFromServer('better-sqlite3');

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-s233-seed-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('prod-scale state seeder (s233)', () => {
  it('refuses to run when no isolated verify-cairn ports.json exists', () => {
    const tmp = makeTempDir();
    assert.throws(() => resolveVerifyStackRunDir(tmp, {}), /verify-cairn ports\.json not found/);
  });

  it('seeds 50-turn/5000-delta streaming, diverged git branch + interrupted session, and 5+1 retry cascade', () => {
    const tmp = makeTempDir();
    const dbPath = path.join(tmp, 'server.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE team (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE project (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, teamId TEXT NOT NULL,
        evidenceStore TEXT NOT NULL, repoKind TEXT, repoName TEXT, localPath TEXT,
        baseBranch TEXT, icon TEXT, color TEXT
      );
      CREATE TABLE todo (
        id TEXT PRIMARY KEY, teamId TEXT NOT NULL, projectId TEXT NOT NULL,
        title TEXT NOT NULL, spec TEXT NOT NULL, phase TEXT NOT NULL,
        phaseAt INTEGER NOT NULL, seqNum INTEGER NOT NULL, orderIndex REAL NOT NULL,
        latestBuildId TEXT, lastRunAt INTEGER, sourceTodo TEXT, supersededBy TEXT,
        output TEXT NOT NULL
      );
      CREATE TABLE build (
        id TEXT PRIMARY KEY, todoId TEXT NOT NULL, withPlan INTEGER NOT NULL,
        triggerSource TEXT NOT NULL, errorMessage TEXT, retryAttempt INTEGER NOT NULL,
        retryStreak INTEGER NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE session (
        id TEXT PRIMARY KEY, teamId TEXT NOT NULL, kind TEXT NOT NULL,
        runtime TEXT NOT NULL, projectId TEXT, status TEXT NOT NULL,
        runEpoch INTEGER NOT NULL, nextGlobalSeq INTEGER NOT NULL,
        epochCursors TEXT NOT NULL, checkpointEveryRecords INTEGER NOT NULL,
        dispatchLossCount INTEGER NOT NULL, createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL, closedAt INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, conversationId TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE TABLE provider (
        id TEXT PRIMARY KEY, teamId TEXT NOT NULL, kind TEXT NOT NULL,
        providerId TEXT NOT NULL, label TEXT NOT NULL, accountName TEXT,
        baseUrl TEXT NOT NULL, api TEXT NOT NULL, authHeader INTEGER NOT NULL,
        compat TEXT NOT NULL, models TEXT NOT NULL, apiKeyCipher TEXT,
        createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE routing_rule (
        id TEXT PRIMARY KEY, teamId TEXT NOT NULL, use TEXT NOT NULL,
        provider TEXT NOT NULL, modelId TEXT NOT NULL, thinkingLevel TEXT,
        machineId TEXT, requiredCapabilities TEXT, seededFromAgentId TEXT,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE machine (
        id TEXT PRIMARY KEY, teamId TEXT NOT NULL, name TEXT NOT NULL,
        online INTEGER NOT NULL, kind TEXT NOT NULL, lastSeenAt INTEGER,
        retiredAt INTEGER
      );
      INSERT INTO team (id, name) VALUES ('team-1', 'Cairn');
    `);
    db.close();

    const summary = seedProdScaleState({
      repoRoot: REPO_ROOT,
      dbPath,
      workBaseDir: path.join(tmp, 'repos'),
    });

    assert.equal(summary.streaming.turns, 50);
    assert.equal(summary.streaming.totalRecords, 5000);
    assert.ok(summary.divergedBranch.behind > 0 && summary.divergedBranch.ahead > 0);
    assert.equal(summary.retries.failedTodoIds.length, 5);
    assert.equal(summary.routingRule.use, 'coordinator');
    assert.equal(summary.routingRule.modelId, 'seed-model');

    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const providerRow = verifyDb
        .prepare('SELECT providerId, authHeader, models FROM provider WHERE id = ?')
        .get(summary.provider.id);
      assert.equal(providerRow.providerId, summary.provider.providerId);
      assert.equal(providerRow.authHeader, 0);
      assert.ok(JSON.parse(providerRow.models).some((m) => m.id === 'seed-model'));

      const ruleRow = verifyDb
        .prepare('SELECT provider, modelId FROM routing_rule WHERE teamId = ? AND use = ?')
        .get('team-1', 'coordinator');
      assert.equal(ruleRow.provider, summary.provider.providerId);
      assert.equal(ruleRow.modelId, 'seed-model');

      const machineRow = verifyDb
        .prepare('SELECT online FROM machine WHERE teamId = ? AND retiredAt IS NULL')
        .get('team-1');
      assert.equal(machineRow.online, 1);
      const msgCnt = verifyDb
        .prepare('SELECT COUNT(*) AS cnt FROM message WHERE conversationId = ?')
        .get(summary.streaming.conversationId).cnt;
      const userCnt = verifyDb
        .prepare("SELECT COUNT(*) AS cnt FROM message WHERE conversationId = ? AND role = 'user'")
        .get(summary.streaming.conversationId).cnt;
      assert.equal(msgCnt, 5000);
      assert.equal(userCnt, 50);

      const sessionRow = verifyDb
        .prepare('SELECT status FROM session WHERE id = ?')
        .get(summary.divergedBranch.buildId);
      assert.equal(sessionRow.status, 'interrupted');

      const activeRow = verifyDb
        .prepare('SELECT phase FROM todo WHERE id = ?')
        .get(summary.retries.activeTodoId);
      assert.equal(activeRow.phase, 'building');
    } finally {
      verifyDb.close();
    }

    const counts = execFileSync(
      'git',
      [
        'rev-list',
        '--left-right',
        '--count',
        `origin/${summary.divergedBranch.branch}...${summary.divergedBranch.branch}`,
      ],
      { cwd: summary.divergedBranch.workDir, encoding: 'utf8' },
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    assert.ok(counts[0] > 0 && counts[1] > 0);
  });
});
