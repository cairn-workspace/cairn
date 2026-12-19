import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../../..');
const DEV_HUB = join(__dirname, 'dev-hub.mjs');
const DEV_RUNNER_SYNC = join(__dirname, 'dev-runner-sync.mjs');
const MARKER_KEY = 'CAIRN_DEV_OWNED_PROBE';

function ephemeralPort() {
  return new Promise((done, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => done(port));
    });
  });
}

function pidsWithMarker(marker) {
  if (process.platform === 'linux') {
    const out = [];
    const ps = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    for (const raw of (ps.stdout ?? '').split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(raw);
      if (!m) continue;
      const pid = Number(m[1]);
      const args = m[2];
      if (pid === process.pid) continue;
      if (args.includes('owned-process.mjs') && args.includes('--sentinel')) continue;
      try {
        const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
        if (env.includes(`${MARKER_KEY}=${marker}`)) out.push({ pid, args });
      } catch {
        // exited
      }
    }
    return out;
  }
  const ps = spawnSync('ps', ['-axEww', '-o', 'pid=,command='], { encoding: 'utf8' });
  const out = [];
  for (const raw of (ps.stdout ?? '').split('\n')) {
    if (!raw.includes(`${MARKER_KEY}=${marker}`)) continue;
    const m = /^\s*(\d+)\s+(.*)$/.exec(raw);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    if (m[2].includes('owned-process.mjs') && m[2].includes('--sentinel')) continue;
    out.push({ pid, args: m[2] });
  }
  return out;
}

async function waitFor(predicate, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(100);
  }
  return predicate();
}

test('dev-hub and dev-runner-sync route child lifecycle exclusively through spawnOwned', () => {
  for (const file of [DEV_HUB, DEV_RUNNER_SYNC]) {
    const src = readFileSync(file, 'utf8');
    assert.match(src, /from\s+['"]\.\.\/owned-process\.mjs['"]/);
    assert.doesNotMatch(src, /\bdetached\s*:(?!\s*false\b)/);
  }
});

test('SIGKILLing dev-runner-sync reaps its spawned daemon process tree without leaking orphans', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dev-owned-sync-'));
  const homeDir = join(tempRoot, 'cairn-home');
  mkdirSync(homeDir, { recursive: true });
  const marker = randomUUID();
  const closedPort = await ephemeralPort();

  let parent = null;
  t.after(() => {
    try {
      parent?.kill('SIGKILL');
    } catch {}
    for (const { pid } of pidsWithMarker(marker)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  parent = spawn(
    process.execPath,
    [
      DEV_RUNNER_SYNC,
      '--server',
      `http://127.0.0.1:${closedPort}`,
      '--interval',
      '3600',
      '--home',
      homeDir,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CAIRN_OWNED_MODE: 'group',
        [MARKER_KEY]: marker,
      },
      stdio: 'ignore',
    },
  );

  const started = await waitFor(() =>
    pidsWithMarker(marker).some((p) => p.pid !== parent.pid && p.args.includes('cli.ts')),
  );
  assert.ok(started, 'expected dev-runner-sync to launch the daemon cli.ts child');

  parent.kill('SIGKILL');
  await new Promise((done) => parent.once('exit', done));

  const reaped = await waitFor(() => pidsWithMarker(marker).length === 0, 8_000);
  assert.ok(
    reaped,
    `expected zero surviving children after SIGKILL, still alive: ${JSON.stringify(pidsWithMarker(marker))}`,
  );
});
