import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  allocateStackPorts,
  assertLiveStack,
  callerRoot,
  refusePortPin,
  STACK_ID_ENV,
} from '../../.agents/skills/verify-cairn/scripts/stack-record.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPTS = join(REPO, '.claude', 'skills', 'verify-cairn', 'scripts');
const LAUNCH = join(SCRIPTS, 'launch.mjs');
const DOCTOR = join(SCRIPTS, 'doctor.mjs');
const STACK_RECORD = join(SCRIPTS, 'stack-record.mjs');
const HC_REAPER = join(SCRIPTS, 'hc-terminal-reaper.mjs');

const roots = [];
const children = [];

function sandbox() {
  const root = makeTestTempDir('verify-stack-isolation-');
  roots.push(root);
  return root;
}

after(() => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  for (const root of roots) releaseTestTempDir(root);
});

function fakeWorktree(name) {
  const root = join(sandbox(), name);
  const skillScripts = join(root, '.claude', 'skills', 'verify-cairn', 'scripts');
  const fakeBin = join(root, 'bin');
  mkdirSync(skillScripts, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(root, 'apps', 'server'), { recursive: true });
  mkdirSync(join(root, 'apps', 'web', 'node_modules', 'vite', 'bin'), { recursive: true });
  writeFileSync(join(root, 'README.md'), '# fake worktree\n');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'README.md'], {
    cwd: root,
  });
  spawnSync(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '-m',
      'fake worktree',
    ],
    { cwd: root },
  );
  symlinkSync(join(REPO, 'scripts'), join(root, 'scripts'));
  cpSync(LAUNCH, join(skillScripts, 'launch.mjs'));
  cpSync(DOCTOR, join(skillScripts, 'doctor.mjs'));
  cpSync(STACK_RECORD, join(skillScripts, 'stack-record.mjs'));
  cpSync(HC_REAPER, join(skillScripts, 'hc-terminal-reaper.mjs'));
  writeFileSync(join(root, 'apps', 'server', 'package.json'), '{}\n');
  writeFileSync(join(root, 'apps', 'web', 'package.json'), '{}\n');

  writeFileSync(
    join(fakeBin, 'pnpm'),
    `#!/usr/bin/env node
const http = require('node:http');
const server = http.createServer((req, res) => {
  const body = req.url === '/api/user/me'
    ? { displayName: 'Owner', id: 'owner' }
    : req.url === '/api/teams'
      ? [{ id: 'team-1' }]
      : [];
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
});
server.listen(Number(process.env.PORT), '127.0.0.1');
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(root, 'apps', 'web', 'node_modules', 'vite', 'bin', 'vite.js'),
    `const http = require('node:http');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>fake</body></html>');
  })
  .listen(port, '127.0.0.1');
`,
  );
  chmodSync(join(root, 'apps', 'web', 'node_modules', 'vite', 'bin', 'vite.js'), 0o755);
  return { root, fakeBin, runDir: join(root, '.claude', 'verify-run') };
}

function launchEnv(worktree, slots) {
  const env = { ...process.env };
  for (const key of ['VERIFY_PORT', 'VERIFY_WEB_PORT', 'VERIFY_REPO_ROOT', 'VERIFY_RUN_DIR']) {
    delete env[key];
  }
  return {
    ...env,
    PATH: `${worktree.fakeBin}:${env.PATH}`,
    CAIRN_HEAVY_SLOTS_DIR: slots,
    CAIRN_LIVE_STACK_SLOTS: '2',
    CAIRN_CPU_SATURATION_PERCENT: '0',
    VERIFY_REPO_ROOT: worktree.root,
    VERIFY_IDLE_TIMEOUT_MS: '0',
    VERIFY_MAX_AGE_MS: '0',
  };
}

function physical(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function startStack(worktree, slots, extraEnv = {}) {
  const child = spawn(
    process.execPath,
    [join(worktree.root, '.claude', 'skills', 'verify-cairn', 'scripts', 'launch.mjs')],
    {
      cwd: worktree.root,
      env: { ...launchEnv(worktree, slots), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  child.output = '';
  child.stdout.on('data', (chunk) => {
    child.output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    child.output += chunk.toString();
  });
  return child;
}

async function until(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function waitForRecord(worktree) {
  return until(() => {
    const file = join(worktree.runDir, 'ports.json');
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return undefined;
    }
  }, `ports.json in ${worktree.runDir}`);
}

function runDoctor(worktree, env) {
  const clean = { ...launchEnv(worktree, join(worktree.root, 'slots')) };
  delete clean.VERIFY_REPO_ROOT;
  return spawnSync(
    process.execPath,
    [join(worktree.root, '.claude', 'skills', 'verify-cairn', 'scripts', 'doctor.mjs')],
    {
      cwd: worktree.root,
      encoding: 'utf8',
      env: { ...clean, VERIFY_REPO_ROOT: worktree.root, VERIFY_RUN_DIR: worktree.runDir, ...env },
    },
  );
}

test('allocateStackPorts hands two worktrees different free ports', async () => {
  const first = await allocateStackPorts();
  const second = await allocateStackPorts();
  assert.notEqual(first.serverPort, first.webPort);
  assert.notEqual(second.serverPort, second.webPort);
  assert.notDeepEqual(first, second);
  for (const port of [first.serverPort, first.webPort, second.serverPort, second.webPort]) {
    assert.ok(port > 0 && port < 65_536, `not a TCP port: ${port}`);
  }
});

test('a port pin is refused instead of reaching a default', () => {
  assert.throws(() => refusePortPin({ VERIFY_PORT: '8791' }), /VERIFY_PORT=8791 is no longer read/);
  assert.throws(
    () => refusePortPin({ VERIFY_WEB_PORT: '5273' }),
    /VERIFY_WEB_PORT=5273 is no longer read/,
  );
  assert.doesNotThrow(() => refusePortPin({ VERIFY_PORT: '' }));
});

test('a script may only declare the worktree it lives in', () => {
  const worktree = fakeWorktree('caller');
  assert.equal(
    callerRoot(worktree.root, { VERIFY_REPO_ROOT: worktree.root }).root,
    physical(worktree.root),
  );
  assert.throws(
    () => callerRoot(worktree.root, { VERIFY_REPO_ROOT: join(worktree.root, 'other') }),
    /points at another checkout/,
  );
});

test('the live listener must carry the stack id recorded in the worktree', async () => {
  const worktree = fakeWorktree('live-id');
  const token = 'stack-token-live';
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const http = require('node:http');
const server = http.createServer((req, res) => res.end('ok'));
server.listen(0, '127.0.0.1', () => console.log(server.address().port));`,
    ],
    {
      env: { ...process.env, [STACK_ID_ENV]: token },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  const port = await until(() => {
    const match = /(\d+)/.exec(output);
    return match ? Number(match[1]) : undefined;
  }, 'fake listener port');
  try {
    const record = {
      stackId: token,
      worktree: physical(worktree.root),
      serverPort: port,
      webPort: port,
    };
    assert.doesNotThrow(() => assertLiveStack(record, worktree.runDir));
    assert.throws(
      () => assertLiveStack({ ...record, stackId: 'another-stack' }, worktree.runDir),
      /not the stack recorded/,
    );
  } finally {
    child.kill('SIGKILL');
  }
});

test('two stacks from two worktrees get different ports and a foreign drive fails loudly', async () => {
  const slots = join(sandbox(), 'slots');
  const first = fakeWorktree('first');
  const second = fakeWorktree('second');
  const firstStack = startStack(first, slots);
  const secondStack = startStack(second, slots);
  const [firstRecord, secondRecord] = await Promise.all([
    waitForRecord(first),
    waitForRecord(second),
  ]);

  try {
    assert.notEqual(firstRecord.serverPort, secondRecord.serverPort);
    assert.notEqual(firstRecord.webPort, secondRecord.webPort);
    assert.notEqual(firstRecord.stackId, secondRecord.stackId);
    assert.equal(firstRecord.teamId, 'team-1');
    assert.equal(secondRecord.teamId, 'team-1');
    assert.equal(firstRecord.worktree, physical(first.root));
    assert.equal(secondRecord.worktree, physical(second.root));

    const own = runDoctor(first, {});
    assert.equal(own.status, 0, `${own.stdout}\n${own.stderr}`);

    const foreign = runDoctor(first, { VERIFY_RUN_DIR: second.runDir });
    assert.notEqual(foreign.status, 0, 'a doctor pointed at another worktree must fail');
    assert.match(
      `${foreign.stdout}${foreign.stderr}`,
      new RegExp(
        `belongs to worktree ${physical(second.root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      ),
    );

    const pinned = runDoctor(first, { VERIFY_PORT: String(secondRecord.serverPort) });
    assert.notEqual(pinned.status, 0, 'a pinned port must fail');
    assert.match(`${pinned.stdout}${pinned.stderr}`, /VERIFY_PORT=.* is no longer read/);
  } finally {
    firstStack.kill('SIGTERM');
    secondStack.kill('SIGTERM');
    await Promise.all([
      new Promise((done) => firstStack.once('exit', done)),
      new Promise((done) => secondStack.once('exit', done)),
    ]);
  }
  assert.match(firstStack.output, /hc terminals: reaped 0\/0/);
  assert.doesNotMatch(firstStack.output, /hc terminals: reap skipped/);
});

test('VERIFY_WEB_ROOT serves the web process from a split checkout while the stack stays owned by the server worktree', async () => {
  const slots = join(sandbox(), 'slots');
  const serverWorktree = fakeWorktree('split-server');
  const webWorktree = fakeWorktree('split-web');
  writeFileSync(
    join(webWorktree.root, 'apps', 'web', 'node_modules', 'vite', 'bin', 'vite.js'),
    `const http = require('node:http');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>split-web-marker</body></html>');
  })
  .listen(port, '127.0.0.1');
`,
  );
  const stack = startStack(serverWorktree, slots, { VERIFY_WEB_ROOT: webWorktree.root });
  try {
    const record = await waitForRecord(serverWorktree);
    assert.equal(record.worktree, physical(serverWorktree.root));
    assert.equal(record.webRoot, physical(webWorktree.root));
    const html = await fetch(`http://127.0.0.1:${record.webPort}/app`).then((res) => res.text());
    assert.match(html, /split-web-marker/);
  } finally {
    stack.kill('SIGTERM');
    await new Promise((done) => stack.once('exit', done));
  }
});
