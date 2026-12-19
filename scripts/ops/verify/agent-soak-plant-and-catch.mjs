#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { startIsolatedSoakStack } from './agent-soak-verify-stack.mjs';
import { syncSoakFailureIssues } from './self-use-failure-intake.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SOAK_SCRIPT = join(REPO_ROOT, 'scripts/ops/verify/agent-soak-fuzz.mjs');

async function startHttpFaultProxy(upstreamOrigin, interceptFn) {
  const server = createHttpServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const intercepted = interceptFn(req);
      if (intercepted) {
        res.writeHead(intercepted.status, intercepted.headers ?? { 'content-type': 'text/plain' });
        res.end(intercepted.body ?? '');
        return;
      }
      const targetUrl = `${upstreamOrigin}${req.url ?? '/'}`;
      const fwdHeaders = { ...req.headers };
      for (const hop of [
        'host',
        'connection',
        'upgrade',
        'keep-alive',
        'proxy-connection',
        'transfer-encoding',
      ]) {
        delete fwdHeaders[hop];
      }
      const upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        redirect: 'manual',
      });
      const resHeaders = {};
      upstreamRes.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (
          lower !== 'transfer-encoding' &&
          lower !== 'content-encoding' &&
          lower !== 'content-length'
        ) {
          resHeaders[key] = val;
        }
      });
      res.writeHead(upstreamRes.status, resHeaders);
      if (upstreamRes.body) {
        const nodeStream = Readable.fromWeb(upstreamRes.body);
        req.on('close', () => nodeStream.destroy());
        nodeStream.on('error', () => res.end());
        nodeStream.pipe(res);
      } else {
        res.end();
      }
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolveClose) => {
        const timer = setTimeout(resolveClose, 2000);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolveClose();
        });
      });
    },
  };
}

function runUnmodifiedSoakCli(args, cwd = REPO_ROOT) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SOAK_SCRIPT, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }, 180_000);
    child.once('close', (code) => {
      clearTimeout(timer);
      let report = null;
      try {
        report = JSON.parse(stdout.trim());
      } catch {}
      resolveRun({
        exitCode: code ?? 1,
        report,
        stdout: stdout.slice(0, 2000),
        stderr: stderr.slice(0, 2000),
      });
    });
  });
}

function createMemoryIssueClient() {
  const issues = [];
  let nextNumber = 1;
  return {
    issues,
    ensureLabel() {},
    listOpenIssues() {
      return issues.filter((i) => i.state !== 'closed').map((i) => ({ ...i }));
    },
    listClosedIssues() {
      return issues.filter((i) => i.state === 'closed').map((i) => ({ ...i }));
    },
    createIssue({ title, body, labels }) {
      const number = nextNumber++;
      const url = `https://github.com/xiechimon/cairn/issues/${number}`;
      issues.push({
        number,
        title,
        body,
        labels,
        url,
        state: 'open',
        updatedAt: new Date().toISOString(),
      });
      return { number, url };
    },
    updateIssue(number, patch) {
      const target = issues.find((i) => i.number === number);
      if (target && patch.body !== undefined) target.body = patch.body;
    },
    closeIssue(number) {
      const target = issues.find((i) => i.number === number);
      if (target) {
        target.state = 'closed';
        target.closedAt = new Date().toISOString();
      }
    },
  };
}

export async function runPlantAndCatchDrill({ repoRoot = REPO_ROOT, outPath = null } = {}) {
  const startedAt = new Date().toISOString();
  const stack = await startIsolatedSoakStack({
    repoRoot,
    withWeb: true,
    withDaemon: false,
  });

  const cases = [];
  const allCapturedFindings = [];

  try {
    const blankWebProxy = await startHttpFaultProxy(stack.webOrigin, (req) => {
      if ((req.url ?? '').startsWith('/app')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '<!doctype html><html><body></body></html>',
        };
      }
      return null;
    });
    try {
      const res = await runUnmodifiedSoakCli([
        '--target-url',
        stack.apiBase,
        '--web-url',
        blankWebProxy.origin,
        '--max-steps',
        '1',
        '--fault-every',
        '0',
        '--seed',
        '21301',
        '--no-record',
        '--json',
      ]);
      const invariants = (res.report?.findings ?? []).map((f) => f.invariant);
      const caught = res.exitCode !== 0 && invariants.includes('blank_screen');
      allCapturedFindings.push(...(res.report?.findings ?? []));
      cases.push({
        name: 'planted_blank_screen',
        planted: 'HTTP proxy blanks HTML body on real verify-cairn /app route',
        caught,
        exitCode: res.exitCode,
        invariants,
        ...(res.report ? {} : { stderr: res.stderr, stdout: res.stdout }),
      });
    } finally {
      await blankWebProxy.close();
    }

    const errorApiProxy = await startHttpFaultProxy(stack.apiBase, (req) => {
      if ((req.url ?? '').startsWith('/api/schedules')) {
        return {
          status: 500,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'planted_internal_server_error' }),
        };
      }
      return null;
    });
    try {
      const res = await runUnmodifiedSoakCli([
        '--target-url',
        errorApiProxy.origin,
        '--web-url',
        stack.webOrigin,
        '--max-steps',
        '5',
        '--fault-every',
        '0',
        '--seed',
        '21302',
        '--no-record',
        '--json',
      ]);
      const invariants = (res.report?.findings ?? []).map((f) => f.invariant);
      const caught =
        res.exitCode !== 0 &&
        (invariants.includes('unhandled_error') || invariants.includes('feature_map_check_failed'));
      allCapturedFindings.push(...(res.report?.findings ?? []));
      cases.push({
        name: 'planted_server_500',
        planted:
          'HTTP proxy returns HTTP 500 on GET /api/schedules against real verify-cairn stack',
        caught,
        exitCode: res.exitCode,
        invariants,
        ...(res.report ? {} : { stderr: res.stderr, stdout: res.stdout }),
      });
    } finally {
      await errorApiProxy.close();
    }

    const dbPath = existsSync(join(stack.homeDir, 'server', 'server.db'))
      ? join(stack.homeDir, 'server', 'server.db')
      : join(stack.homeDir, 'server.db');
    const stuckTodoRes = await fetch(`${stack.apiBase}/api/projects/${stack.projectId}/todos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'planted-stuck-task-s213',
        spec: 'planted stuck task without waiting reason',
      }),
    });
    const stuckTodo = await stuckTodoRes.json();
    const plantedSessionId = `planted-stuck-sess-${Date.now()}`;
    const db = new DatabaseSync(dbPath);
    const oldMs = Date.now() - 600_000;
    try {
      db.prepare(
        `INSERT INTO session (id, teamId, kind, runtime, projectId, status, runEpoch, nextGlobalSeq, epochCursors, checkpointEveryRecords, dispatchLossCount, createdAt, updatedAt)
         VALUES (?, ?, 'worker', 'pi', ?, 'active', 1, 1, '{}', 1000, 0, ?, ?)`,
      ).run(plantedSessionId, stack.teamId, stack.projectId, oldMs, oldMs);
      db.prepare("UPDATE todo SET latestBuildId = ?, phase = 'building' WHERE id = ?").run(
        plantedSessionId,
        stuckTodo.id,
      );
    } finally {
      db.close();
    }
    try {
      const res = await runUnmodifiedSoakCli([
        '--target-url',
        stack.apiBase,
        '--web-url',
        stack.webOrigin,
        '--max-steps',
        '2',
        '--fault-every',
        '0',
        '--seed',
        '21303',
        '--no-record',
        '--json',
      ]);
      const invariants = (res.report?.findings ?? []).map((f) => f.invariant);
      const caught = res.exitCode !== 0 && invariants.includes('stuck_task_no_reason');
      allCapturedFindings.push(...(res.report?.findings ?? []));
      cases.push({
        name: 'planted_stuck_task',
        planted:
          'Inserted real stale active worker session (updatedAt 10m ago) linked to open todo with no waitingOn/quotaWait/retry/blockedBy in isolated server.db',
        caught,
        exitCode: res.exitCode,
        invariants,
      });
    } finally {
      const cleanDb = new DatabaseSync(dbPath);
      try {
        cleanDb
          .prepare("UPDATE todo SET latestBuildId = NULL, phase = 'todo' WHERE id = ?")
          .run(stuckTodo.id);
        cleanDb.prepare('DELETE FROM session WHERE id = ?').run(plantedSessionId);
      } finally {
        cleanDb.close();
      }
    }

    const orphanProc = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 120000)', '--', stack.homeDir],
      { stdio: 'ignore' },
    );
    try {
      const res = await runUnmodifiedSoakCli([
        '--target-url',
        stack.apiBase,
        '--web-url',
        stack.webOrigin,
        '--home-dir',
        stack.homeDir,
        '--server-pid',
        String(stack.getServerPid()),
        '--max-steps',
        '2',
        '--fault-every',
        '0',
        '--seed',
        '21304',
        '--no-record',
        '--json',
      ]);
      const invariants = (res.report?.findings ?? []).map((f) => f.invariant);
      const caught = res.exitCode !== 0 && invariants.includes('orphan_process');
      allCapturedFindings.push(...(res.report?.findings ?? []));
      cases.push({
        name: 'planted_orphan_process',
        planted: `Spawned real orphan process pid=${orphanProc.pid} carrying isolated homeDir marker`,
        caught,
        exitCode: res.exitCode,
        invariants,
        orphanCount: res.report?.orphanCount ?? 0,
        ...(res.report ? {} : { stderr: res.stderr, stdout: res.stdout }),
      });
    } finally {
      try {
        orphanProc.kill('SIGKILL');
      } catch {}
    }

    const leakerProc = spawn(
      process.execPath,
      [
        '-e',
        'const bufs = []; let n = 0; const t = setInterval(() => { n += 1; if (n >= 4 && n <= 12) { bufs.push(Buffer.alloc(16 * 1024 * 1024, n)); } }, 600); setTimeout(() => { clearInterval(t); console.log(bufs.length); }, 60000);',
      ],
      { stdio: 'ignore' },
    );
    try {
      const res = await runUnmodifiedSoakCli([
        '--target-url',
        stack.apiBase,
        '--web-url',
        stack.webOrigin,
        '--server-pid',
        String(leakerProc.pid),
        '--max-steps',
        '8',
        '--fault-every',
        '0',
        '--seed',
        '21305',
        '--no-record',
        '--json',
      ]);
      const invariants = (res.report?.findings ?? []).map((f) => f.invariant);
      const caught =
        res.exitCode !== 0 &&
        invariants.includes('memory_growth_unbounded') &&
        (res.report?.serverRssGrowthRatio ?? 0) > 1.5;
      allCapturedFindings.push(...(res.report?.findings ?? []));
      cases.push({
        name: 'planted_rss_leak',
        planted: `Spawned real Node process pid=${leakerProc.pid} allocating 144MB live Buffers mid-run`,
        caught,
        exitCode: res.exitCode,
        invariants,
        serverRssBaselineMb: res.report?.serverRssBaselineMb ?? null,
        serverRssEndingMb: res.report?.serverRssEndingMb ?? null,
        serverRssGrowthRatio: res.report?.serverRssGrowthRatio ?? null,
        ...(res.report ? {} : { stderr: res.stderr, stdout: res.stdout }),
      });
    } finally {
      try {
        leakerProc.kill('SIGKILL');
      } catch {}
    }

    const dedupClient = createMemoryIssueClient();
    const syntheticCombinedReport = {
      startedAt,
      finishedAt: new Date().toISOString(),
      mode: 'verify-stack',
      seed: 21300,
      stepsCompleted: 15,
      verdict: 'fail',
      findings: allCapturedFindings,
    };
    const firstSync = syncSoakFailureIssues({
      report: syntheticCombinedReport,
      client: dedupClient,
      dryRun: false,
    });
    const secondSync = syncSoakFailureIssues({
      report: syntheticCombinedReport,
      client: dedupClient,
      dryRun: false,
    });
    cases.push({
      name: 'auto_failure_issue_dedup',
      planted:
        'Synced all captured real plant-and-catch findings twice through auto:failure intake',
      caught:
        firstSync.created.length >= 4 &&
        secondSync.created.length === 0 &&
        secondSync.updated.length === firstSync.created.length,
      firstCreated: firstSync.created.length,
      secondCreated: secondSync.created.length,
      secondUpdated: secondSync.updated.length,
      fingerprints: firstSync.created.map((c) => ({
        fingerprint: c.fingerprint,
        title: c.title,
      })),
    });
  } finally {
    await stack.stop();
  }

  const allCaught = cases.every((c) => c.caught);
  const summary = {
    schema: 'agent-soak-plant-and-catch/1',
    startedAt,
    finishedAt: new Date().toISOString(),
    soakScript: 'scripts/ops/verify/agent-soak-fuzz.mjs',
    ok: allCaught,
    casesTotal: cases.length,
    casesCaught: cases.filter((c) => c.caught).length,
    cases,
  };

  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeFileSync(resolve(outPath), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  return summary;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  let outPath = null;
  let json = false;
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i] === '--out') outPath = process.argv[++i];
    else if (process.argv[i] === '--json') json = true;
  }
  runPlantAndCatchDrill({ outPath })
    .then((summary) => {
      if (json) console.log(JSON.stringify(summary, null, 2));
      else {
        console.log(
          `plant-and-catch ${summary.ok ? 'PASS' : 'FAIL'} caught=${summary.casesCaught}/${summary.casesTotal}`,
        );
        for (const c of summary.cases) {
          console.log(`  [${c.caught ? 'CAUGHT' : 'MISSED'}] ${c.name}: ${c.planted}`);
        }
      }
      process.exit(summary.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(err?.stack ?? String(err));
      process.exit(1);
    });
}
