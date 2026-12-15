import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const SEED_PREFIX = 's233-seed';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function resolveVerifyStackRunDir(repoRoot, env = process.env) {
  const runDir = env.VERIFY_RUN_DIR
    ? path.resolve(env.VERIFY_RUN_DIR)
    : path.join(repoRoot, '.claude', 'verify-run');
  const portsPath = path.join(runDir, 'ports.json');
  if (!fs.existsSync(portsPath)) {
    throw new Error(
      `verify-cairn ports.json not found at ${portsPath}; start an isolated verify stack first`,
    );
  }
  const ports = JSON.parse(fs.readFileSync(portsPath, 'utf8'));
  const resolvedRunDir = ports.runDir ? path.resolve(ports.runDir) : runDir;
  const dbPath = path.join(resolvedRunDir, 'home', 'server', 'server.db');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`verify-cairn server.db not found at ${dbPath}`);
  }
  return { runDir: resolvedRunDir, dbPath, ports };
}

export function createDivergedGitRepo(baseDir, branch = 'cairn/s226-diverged-task') {
  const bareDir = path.join(baseDir, 'origin.git');
  const workDir = path.join(baseDir, 'work');
  const peerDir = path.join(baseDir, 'peer');

  fs.rmSync(bareDir, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(peerDir, { recursive: true, force: true });
  fs.mkdirSync(baseDir, { recursive: true });

  git(baseDir, ['init', '--bare', bareDir]);
  git(baseDir, ['clone', bareDir, workDir]);
  git(workDir, ['config', 'user.name', 'Cairn Seeder']);
  git(workDir, ['config', 'user.email', 'seeder@cairn.local']);
  git(workDir, ['checkout', '-b', 'main']);
  fs.writeFileSync(path.join(workDir, 'README.md'), '# s233 diverged fixture\n', 'utf8');
  git(workDir, ['add', 'README.md']);
  git(workDir, ['commit', '-m', 'chore: initial base commit']);
  git(workDir, ['push', '-u', 'origin', 'main']);

  git(workDir, ['checkout', '-b', branch]);
  fs.writeFileSync(path.join(workDir, 'task.txt'), 'shared base\n', 'utf8');
  git(workDir, ['add', 'task.txt']);
  git(workDir, ['commit', '-m', 'feat: shared branch base']);
  git(workDir, ['push', '-u', 'origin', branch]);

  git(baseDir, ['clone', bareDir, peerDir]);
  git(peerDir, ['config', 'user.name', 'Cairn Remote Peer']);
  git(peerDir, ['config', 'user.email', 'peer@cairn.local']);
  git(peerDir, ['checkout', branch]);
  fs.writeFileSync(path.join(peerDir, 'remote-only.txt'), 'remote advance\n', 'utf8');
  git(peerDir, ['add', 'remote-only.txt']);
  git(peerDir, ['commit', '-m', 'feat: remote advance on task branch']);
  git(peerDir, ['push', 'origin', branch]);
  fs.rmSync(peerDir, { recursive: true, force: true });

  fs.writeFileSync(path.join(workDir, 'local-only.txt'), 'local unpushed advance\n', 'utf8');
  git(workDir, ['add', 'local-only.txt']);
  git(workDir, ['commit', '-m', 'feat: local unpushed commit']);
  git(workDir, ['fetch', 'origin']);

  const counts = git(workDir, [
    'rev-list',
    '--left-right',
    '--count',
    `origin/${branch}...${branch}`,
  ])
    .split(/\s+/)
    .map(Number);

  return {
    bareDir,
    workDir,
    branch,
    behind: counts[0] ?? 0,
    ahead: counts[1] ?? 0,
  };
}

export function seedProdScaleState({
  repoRoot,
  dbPath,
  workBaseDir,
  streamsDir = path.join(path.dirname(dbPath), '..', 'streams'),
  turns = 50,
  deltasPerTurn = 99,
  failedRetryCount = 5,
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`server.db not found at ${dbPath}`);
  }
  const requireFromServer = createRequire(path.join(repoRoot, 'apps', 'server', 'package.json'));
  const Database = requireFromServer('better-sqlite3');
  const db = new Database(dbPath);

  const projectId = `${SEED_PREFIX}-project`;
  const streamingTodoId = `${SEED_PREFIX}-todo-streaming`;
  const streamingBuildId = `${SEED_PREFIX}-build-streaming`;
  const divergedTodoId = `${SEED_PREFIX}-todo-diverged`;
  const divergedBuildId = `${SEED_PREFIX}-build-diverged`;
  const activeRetryTodoId = `${SEED_PREFIX}-todo-retry-active`;
  const activeRetryBuildId = `${SEED_PREFIX}-build-retry-active`;
  const failedTodoIds = Array.from(
    { length: failedRetryCount },
    (_, i) => `${SEED_PREFIX}-todo-retry-fail-${i + 1}`,
  );
  const failedBuildIds = Array.from(
    { length: failedRetryCount },
    (_, i) => `${SEED_PREFIX}-build-retry-fail-${i + 1}`,
  );

  const divergedBranch = createDivergedGitRepo(
    path.join(workBaseDir, 's226-diverged'),
    'cairn/s226-diverged-task',
  );

  try {
    const teamRow = db.prepare('SELECT id FROM team LIMIT 1').get();
    if (!teamRow?.id) {
      throw new Error('Cannot seed prod-scale state: no team row exists in server.db');
    }
    const teamId = teamRow.id;
    const now = Date.now();

    const maxSeqRow = db.prepare('SELECT COALESCE(MAX(seqNum), 0) AS maxSeq FROM todo').get();
    let nextSeq = Number(maxSeqRow?.maxSeq ?? 0) + 1;

    const providerRowId = `${SEED_PREFIX}-provider`;
    const providerId = `${SEED_PREFIX}-gw`;
    const modelId = 'seed-model';
    const routingRuleId = `${SEED_PREFIX}-routing-coordinator`;
    const machineId = `${SEED_PREFIX}-machine`;
    const userTableExists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user'")
      .get();
    const userRow = userTableExists ? db.prepare('SELECT id FROM user LIMIT 1').get() : null;
    const createdBy = userRow?.id ?? `${SEED_PREFIX}-user`;

    const cleanupIds = [streamingTodoId, divergedTodoId, activeRetryTodoId, ...failedTodoIds];
    const cleanupBuildIds = [
      streamingBuildId,
      divergedBuildId,
      activeRetryBuildId,
      ...failedBuildIds,
    ];

    const tx = db.transaction(() => {
      for (const bid of cleanupBuildIds) {
        db.prepare('DELETE FROM message WHERE conversationId = ?').run(bid);
        db.prepare('DELETE FROM session WHERE id = ?').run(bid);
        db.prepare('DELETE FROM build WHERE id = ?').run(bid);
      }
      for (const tid of cleanupIds) {
        db.prepare('DELETE FROM todo WHERE id = ?').run(tid);
      }
      db.prepare('DELETE FROM project WHERE id = ?').run(projectId);
      db.prepare('DELETE FROM routing_rule WHERE teamId = ? AND use = ?').run(
        teamId,
        'coordinator',
      );
      db.prepare('DELETE FROM provider WHERE id = ?').run(providerRowId);
      db.prepare('DELETE FROM machine WHERE id = ?').run(machineId);

      db.prepare(
        `INSERT INTO provider (
          id, teamId, kind, providerId, label, accountName, baseUrl, api, authHeader,
          compat, models, apiKeyCipher, createdBy, createdAt, updatedAt
        ) VALUES (?, ?, 'custom', ?, ?, NULL, 'http://127.0.0.1:1/v1', 'openai-completions', 0, '{}', ?, NULL, ?, ?, ?)`,
      ).run(
        providerRowId,
        teamId,
        providerId,
        'Seed Model Gateway',
        JSON.stringify([{ id: modelId, name: 'Seed Model' }]),
        createdBy,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO routing_rule (
          id, teamId, use, provider, modelId, thinkingLevel, machineId,
          requiredCapabilities, seededFromAgentId, createdAt, updatedAt
        ) VALUES (?, ?, 'coordinator', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run(routingRuleId, teamId, providerId, modelId, now, now);

      const onlineMachines = db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM machine WHERE teamId = ? AND online = 1 AND retiredAt IS NULL',
        )
        .get(teamId);
      if (Number(onlineMachines?.cnt ?? 0) === 0) {
        db.prepare(
          `INSERT INTO machine (id, teamId, name, online, kind, lastSeenAt)
           VALUES (?, ?, 's233-seed-runner', 1, 'local', ?)`,
        ).run(machineId, teamId, now);
      }

      db.prepare(
        `INSERT INTO project (id, name, teamId, evidenceStore, repoKind, repoName, localPath, baseBranch, icon, color)
         VALUES (?, ?, ?, 'attachments', 'local', ?, ?, 'main', 'folder', 'amber')`,
      ).run(
        projectId,
        'Prod-Scale Seeded Workspace',
        teamId,
        's233-prod-scale',
        divergedBranch.workDir,
      );

      const insertTodo = db.prepare(
        `INSERT INTO todo (
          id, teamId, projectId, title, spec, phase, phaseAt, seqNum, orderIndex,
          latestBuildId, lastRunAt, sourceTodo, supersededBy, output
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'code')`,
      );
      const insertBuild = db.prepare(
        `INSERT INTO build (
          id, todoId, withPlan, triggerSource, errorMessage, retryAttempt, retryStreak, createdAt
        ) VALUES (?, ?, 0, 'user', ?, ?, ?, ?)`,
      );
      const insertSession = db.prepare(
        `INSERT INTO session (
          id, teamId, kind, runtime, projectId, status, runEpoch, nextGlobalSeq,
          epochCursors, checkpointEveryRecords, dispatchLossCount, createdAt, updatedAt, closedAt
        ) VALUES (?, ?, 'worker', 'claude', ?, ?, 1, 1, '{}', 1000, 0, ?, ?, ?)`,
      );

      insertTodo.run(
        streamingTodoId,
        teamId,
        projectId,
        '50-turn / 5,000-delta streaming transcript',
        'Production-scale streaming fixture for s209 & s231',
        'done',
        now - 10_000,
        nextSeq++,
        1,
        streamingBuildId,
        now - 10_000,
        null,
        null,
      );
      insertBuild.run(streamingBuildId, streamingTodoId, null, 0, 0, now - 600_000);
      const totalStreamingRecords = turns * (1 + deltasPerTurn);
      db.prepare(
        `INSERT INTO session (
          id, teamId, kind, runtime, projectId, status, runEpoch, nextGlobalSeq,
          epochCursors, checkpointEveryRecords, dispatchLossCount, createdAt, updatedAt, closedAt
        ) VALUES (?, ?, 'worker', 'claude', ?, 'completed', 1, ?, ?, 1000, 0, ?, ?, ?)`,
      ).run(
        streamingBuildId,
        teamId,
        projectId,
        totalStreamingRecords + 1,
        JSON.stringify({ 1: totalStreamingRecords - 1 }),
        now - 600_000,
        now - 10_000,
        now - 10_000,
      );

      const insertMsg = db.prepare(
        `INSERT INTO message (id, conversationId, role, content, createdAt)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const oarStreamLines = [];
      let msgTs = now - 590_000;
      let globalSeq = 1;
      let oarSeq = 0;
      for (let t = 1; t <= turns; t += 1) {
        const userText = `Turn ${t}: verify production-scale streaming load`;
        const userTs = msgTs++;
        insertMsg.run(
          `${SEED_PREFIX}-msg-u-${t}`,
          streamingBuildId,
          'user',
          JSON.stringify(userText),
          userTs,
        );
        oarStreamLines.push(
          JSON.stringify({
            v: 1,
            sessionId: streamingBuildId,
            runEpoch: 1,
            globalSeq: globalSeq++,
            oarSeq: oarSeq++,
            at: userTs,
            kind: 'user',
            payload: { text: userText },
          }),
        );
        for (let d = 1; d <= deltasPerTurn; d += 1) {
          const chunkText = `[turn ${t} delta ${d}] streaming chunk verified. `;
          const chunkTs = msgTs++;
          insertMsg.run(
            `${SEED_PREFIX}-msg-a-${t}-${d}`,
            streamingBuildId,
            'assistant',
            JSON.stringify({
              type: 'text',
              text: chunkText.trim(),
            }),
            chunkTs,
          );
          oarStreamLines.push(
            JSON.stringify({
              v: 1,
              sessionId: streamingBuildId,
              runEpoch: 1,
              globalSeq: globalSeq++,
              oarSeq: oarSeq++,
              at: chunkTs,
              kind: 'assistant',
              payload: { text: chunkText },
            }),
          );
        }
      }
      fs.mkdirSync(streamsDir, { recursive: true });
      const streamFilePath = path.join(streamsDir, `${streamingBuildId}.jsonl`);
      fs.writeFileSync(streamFilePath, `${oarStreamLines.join('\n')}\n`, 'utf8');

      insertTodo.run(
        divergedTodoId,
        teamId,
        projectId,
        'Diverged remote branch + daemon restart recovery',
        'Local branch and origin task branch diverged while worker session interrupted',
        'building',
        now - 5_000,
        nextSeq++,
        2,
        divergedBuildId,
        now - 5_000,
        null,
        null,
      );
      insertBuild.run(divergedBuildId, divergedTodoId, null, 0, 0, now - 30_000);
      insertSession.run(
        divergedBuildId,
        teamId,
        projectId,
        'interrupted',
        now - 30_000,
        now - 5_000,
        now - 5_000,
      );

      for (let i = 0; i < failedRetryCount; i += 1) {
        const attempt = i + 1;
        const tid = failedTodoIds[i];
        const bid = failedBuildIds[i];
        const prevTid = i > 0 ? failedTodoIds[i - 1] : null;
        const ts = now - (failedRetryCount - i + 1) * 20_000;
        insertTodo.run(
          tid,
          teamId,
          projectId,
          `Retry cascade attempt #${attempt}`,
          'Repeated failure before superseded active retry',
          'failed',
          ts,
          nextSeq++,
          3 + i,
          bid,
          ts,
          prevTid,
          activeRetryTodoId,
        );
        insertBuild.run(
          bid,
          tid,
          `Transient runner failure on attempt #${attempt}`,
          attempt,
          attempt,
          ts - 5_000,
        );
        insertSession.run(bid, teamId, projectId, 'failed', ts - 5_000, ts, ts);
      }

      insertTodo.run(
        activeRetryTodoId,
        teamId,
        projectId,
        'Active superseded retry (attempt #6)',
        'Supersedes 5 consecutive failed retry attempts',
        'building',
        now - 2_000,
        nextSeq++,
        3 + failedRetryCount,
        activeRetryBuildId,
        now - 2_000,
        failedTodoIds[failedTodoIds.length - 1],
        null,
      );
      insertBuild.run(
        activeRetryBuildId,
        activeRetryTodoId,
        null,
        failedRetryCount + 1,
        0,
        now - 2_000,
      );
      insertSession.run(
        activeRetryBuildId,
        teamId,
        projectId,
        'active',
        now - 2_000,
        now - 1_000,
        null,
      );
    });

    tx();

    return {
      ok: true,
      dbPath,
      projectId,
      provider: {
        id: providerRowId,
        providerId,
        modelId,
      },
      routingRule: {
        id: routingRuleId,
        use: 'coordinator',
        provider: providerId,
        modelId,
      },
      streaming: {
        todoId: streamingTodoId,
        streamFile: path.join(streamsDir, `${streamingBuildId}.jsonl`),
        buildId: streamingBuildId,
        conversationId: streamingBuildId,
        turns,
        totalRecords: turns * (1 + deltasPerTurn),
      },
      divergedBranch: {
        todoId: divergedTodoId,
        buildId: divergedBuildId,
        sessionStatus: 'interrupted',
        ...divergedBranch,
      },
      retries: {
        failedTodoIds,
        failedBuildIds,
        activeTodoId: activeRetryTodoId,
        activeBuildId: activeRetryBuildId,
      },
    };
  } finally {
    db.close();
  }
}
