import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { selectSpecs } from './e2e-affected-select.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const repo = resolve('.');
const require = createRequire(import.meta.url);

function pinSingleSlot(file) {
  const source = readFileSync(file, 'utf8');
  const pinned = source.replace(
    'const CORES_PER_BUDGET_UNIT = 2;',
    'const CORES_PER_BUDGET_UNIT = 4096;',
  );
  assert.notEqual(pinned, source, `${file} still states the cores per budget unit`);
  writeFileSync(file, pinned);
}
const runners = {
  vitest: join(require.resolve('vitest/package.json'), '../vitest.mjs'),
  playwright: join(require.resolve('@playwright/test/package.json'), '../cli.js'),
  node: undefined,
};
function deadPid(env) {
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      'console.log(JSON.stringify({pid:process.pid,slots:process.env.CAIRN_HEAVY_SLOTS_DIR}))',
    ],
    { encoding: 'utf8', env },
  );
  const probe = JSON.parse(result.stdout);
  assert.equal(probe.slots, env.CAIRN_HEAVY_SLOTS_DIR);
  return String(probe.pid);
}
function fixture(t) {
  const root = makeTestTempDir('heavy-admission-');
  const children = [];
  t.after(async () => {
    for (const child of children) child.process.kill('SIGKILL');
    await Promise.all(children.map((child) => child.done));
    releaseTestTempDir(root);
  });
  mkdirSync(join(root, 'scripts/testing'), { recursive: true });
  for (const dir of ['apps/server', 'apps/web', 'apps/daemon', 'integration', 'eval'])
    mkdirSync(join(root, dir), { recursive: true });
  for (const name of [
    'heavy-slots.mjs',
    'owned-process.mjs',
    'scrub-git-env.mjs',
    'timed-partition.mjs',
    'test-admission.mjs',
  ]) {
    if (existsSync(join(repo, 'scripts/testing', name)))
      cpSync(join(repo, 'scripts/testing', name), join(root, 'scripts/testing', name));
  }
  pinSingleSlot(join(root, 'scripts/testing/heavy-slots.mjs'));
  cpSync('vitest.config.ts', join(root, 'vitest.config.ts'));
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const packageDir = join(root, 'packages/shared');
  mkdirSync(join(packageDir, 'test'), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), '{"type":"module","name":"fixture"}');
  for (const name of ['admission', 'second', 'third', 'fourth', 'fifth'])
    writeFileSync(
      join(packageDir, 'test', `${name}.test.ts`),
      `
import { test, expect } from 'vitest';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
test('actual worker admission', async () => {
  if (process.env.DEAD_PID) {
    const lock = JSON.parse(readFileSync(process.env.CAIRN_HEAVY_SLOTS_DIR + '/slot-1.lock', 'utf8'));
    expect(lock.pid).not.toBe(Number(process.env.DEAD_PID));
  }
  writeFileSync(process.env.MARKER, 'started');
  while (!existsSync(process.env.RELEASE)) await sleep(20);
}, 30000);
`,
    );
  const env = {
    ...process.env,
    CAIRN_OWNED_MODE: 'group',
    CI: '',
    CAIRN_HEAVY_SLOTS_DIR: join(root, 'locks'),
    CAIRN_CPU_SATURATION_PERCENT: '0',
    CAIRN_LOCAL_HEAVY: '1',
  };
  delete env.CAIRN_HEAVY_SLOT;
  delete env.CAIRN_HEAVY_SLOT_OWNER;
  delete env.CAIRN_HEAVY_GATE_BYPASS;
  mkdirSync(env.CAIRN_HEAVY_SLOTS_DIR);
  function start(args, extra = {}, cwd = root) {
    const [, runner, ...rest] = args;
    const child = spawn(process.execPath, runners[runner] ? [runners[runner], ...rest] : rest, {
      cwd,
      env: { ...env, MARKER: join(root, 'started'), RELEASE: join(root, 'release'), ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const watched = {
      process: child,
      output: '',
      closed: false,
      done: new Promise((done) => child.once('close', done)),
    };
    child.once('close', () => {
      watched.closed = true;
    });
    child.stdout.on('data', (chunk) => {
      watched.output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      watched.output += chunk;
    });
    children.push(watched);
    return watched;
  }
  const writeOwner = (owner = { pid: process.pid, cwd: root }) =>
    writeFileSync(join(env.CAIRN_HEAVY_SLOTS_DIR, 'slot-1.lock'), JSON.stringify(owner));
  const holder = () =>
    start([
      'exec',
      'node',
      'scripts/testing/heavy-slots.mjs',
      'run',
      '--',
      process.execPath,
      '-e',
      'console.log("HOLDER");setInterval(()=>{},1000)',
    ]);
  return { root, env, start, writeOwner, holder };
}
async function until(child, check = () => /queued, position/.test(child.output)) {
  const deadline = Date.now() + 40_000;
  while (!check()) {
    assert.ok(!child.closed && Date.now() < deadline, `runner condition failed\n${child.output}`);
    await sleep(20);
  }
}
const HEAVY_FILES = [
  'admission.test.ts',
  'second.test.ts',
  'third.test.ts',
  'fourth.test.ts',
  'fifth.test.ts',
];
const vitestArgs = ['exec', 'vitest', 'run', ...HEAVY_FILES, '--maxWorkers=4'];
const serialVitestArgs = ['exec', 'vitest', 'run', ...HEAVY_FILES, '--maxWorkers=1'];
test('two direct Vitest runs serialize with one slot', async (t) => {
  const { root, start } = fixture(t);
  const release = join(root, 'release');
  const first = start(serialVitestArgs, { MARKER: join(root, 'first'), RELEASE: release });
  await until(first, () => existsSync(join(root, 'first')));
  const second = start(serialVitestArgs, { MARKER: join(root, 'second'), RELEASE: release });
  await until(
    second,
    () => /queued, position/.test(second.output) || existsSync(join(root, 'second')),
  );
  assert.equal(existsSync(join(root, 'second')), false);
  assert.match(second.output, /lane \w[^,]*, pid \d+, /);
  writeFileSync(release, 'go');
  assert.equal(await first.done, 0, first.output);
  assert.equal(await second.done, 0, second.output);
});
test('direct Vitest reclaims a dead lease before starting its worker', async (t) => {
  const { root, env, start, writeOwner } = fixture(t);
  const dead = deadPid(env);
  writeOwner({ pid: Number(dead) });
  writeFileSync(join(root, 'release'), 'go');
  const run = start(vitestArgs, { DEAD_PID: dead });
  assert.equal(await run.done, 0, run.output);
  assert.equal(existsSync(join(root, 'started')), true);
  assert.equal(existsSync(join(env.CAIRN_HEAVY_SLOTS_DIR, 'slot-1.lock')), false);
});
test('CI with an existing directory queues instead of bypassing the holder', async (t) => {
  const { root, start, holder: startHolder } = fixture(t);
  const holder = startHolder();
  await until(holder, () => /HOLDER/.test(holder.output));
  const run = start(vitestArgs, { CI: 'true' });
  await until(run);
  assert.equal(existsSync(join(root, 'started')), false);
});
test('Playwright admission precedes webServer startup and spans the test run', async (t) => {
  const { root, start, env, writeOwner } = fixture(t);
  const web = join(root, 'apps/web');
  mkdirSync(join(web, 'e2e'), { recursive: true });
  for (const name of ['playwright.config.ts', 'package.json'])
    cpSync(join(repo, 'apps/web', name), join(web, name));
  const marker = join(root, 'server-started');
  const closed = createServer();
  await new Promise((done) => closed.listen(0, '127.0.0.1', done));
  const closedPort = closed.address().port;
  await new Promise((done) => closed.close(done));
  writeFileSync(
    join(web, 'probe.config.ts'),
    `
import base from './playwright.config.ts';
export default { ...base, globalSetup: undefined, testDir: './e2e', webServer: {
 command: ${JSON.stringify(`"${process.execPath}" server.cjs`)}, url: 'http://127.0.0.1:${closedPort}', timeout: 1000
} };
`,
  );
  writeFileSync(
    join(web, 'server.cjs'),
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');setInterval(()=>{},1000);`,
  );
  writeFileSync(
    join(web, 'e2e/probe.spec.ts'),
    "import { test } from '@playwright/test'; test('probe', () => {});\n",
  );
  const dead = deadPid(env);
  writeOwner();
  const run = start(
    ['exec', 'playwright', 'test', '--config=probe.config.ts', 'e2e/probe.spec.ts'],
    {},
    web,
  );
  await until(run);
  assert.equal(existsSync(marker), false);
  writeOwner({ pid: Number(dead) });
  await until(run, () => existsSync(marker));
  assert.notEqual(await run.done, 0);
  assert.equal(existsSync(join(env.CAIRN_HEAVY_SLOTS_DIR, 'slot-1.lock')), false);
});
test('CI takes a slot even when its directory does not exist yet', async (t) => {
  const { root, start } = fixture(t);
  const missing = join(root, 'absent');
  writeFileSync(join(root, 'release'), 'go');
  const run = start(vitestArgs, { CI: 'true', CAIRN_HEAVY_SLOTS_DIR: missing });
  assert.equal(await run.done, 0, run.output);
  assert.match(run.output, /acquired slot 1\/1/);
  assert.equal(existsSync(join(missing, 'slot-1.lock')), false, 'released on exit');
  assert.equal(existsSync(join(root, 'started')), true);
});

test('a one-file run takes no slot while every slot is held', async (t) => {
  const { root, start, holder: startHolder } = fixture(t);
  const holder = startHolder();
  await until(holder, () => /HOLDER/.test(holder.output));
  writeFileSync(join(root, 'release'), 'go');
  const run = start(['exec', 'vitest', 'run', 'admission.test.ts', '--maxWorkers=1'], {
    MARKER: join(root, 'light'),
  });
  assert.equal(await run.done, 0, run.output);
  assert.equal(existsSync(join(root, 'light')), true);
  assert.match(run.output, /1 test file is light work; taking no slot/);
  assert.doesNotMatch(run.output, /queued, position/);
});
for (const [dir, config] of [
  ['packages/shared', 'vitest.config.ts'],
  ['apps/server', 'vitest.config.ts'],
  ['apps/web', 'vitest.config.ts'],
  ['apps/daemon', 'vitest.config.ts'],
  ['integration', 'vitest.config.ts'],
  ['eval', 'vitest.config.ts'],
]) {
  test(`direct configuration admission: ${dir}/${config}`, async (t) => {
    const { root, start, writeOwner } = fixture(t);
    const cwd = join(root, dir);
    const source = join(repo, dir, config);
    if (existsSync(source)) cpSync(source, join(cwd, config));
    writeOwner();
    const args =
      config === 'vitest.config.ts'
        ? vitestArgs
        : ['exec', 'playwright', 'test', '--list', `--config=${config}`];
    await until(start(args, {}, cwd));
  });
}
test('parallel configuration module copies share one pending admission', async (t) => {
  const { root, start } = fixture(t);
  const run = start([
    'exec',
    'node',
    '--input-type=module',
    '-e',
    `
const [a, b] = await Promise.all([import('./scripts/testing/test-admission.mjs?a'), import('./scripts/testing/test-admission.mjs?b')]);
const [first, second] = await Promise.all([a.admitTestRun(), b.admitTestRun()]);
if (first !== second || first.owner !== process.pid) process.exit(1);
console.log('SHARED');
`,
  ]);
  assert.equal(await run.done, 0, run.output);
  assert.match(run.output, /SHARED/);
  assert.equal(existsSync(join(root, 'locks/slot-1.lock')), false);
});

test('a forged inherited lease from an unrelated live process still queues', async (t) => {
  const { root, start, holder: startHolder } = fixture(t);
  const holder = startHolder();
  await until(holder, () => /HOLDER/.test(holder.output));
  const run = start(vitestArgs, {
    CAIRN_HEAVY_SLOT: '1',
    CAIRN_HEAVY_SLOT_OWNER: String(holder.process.pid),
  });
  await until(run);
  assert.equal(existsSync(join(root, 'started')), false);
});

test('a descendant reuses a live lease held by container PID 1', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { root, start, writeOwner } = fixture(t);
  const probe = join(root, 'init.sock');
  const server = createServer((connection) => connection.end());
  await new Promise((done) => server.listen(probe, done));
  t.after(() => server.close());
  writeOwner({ pid: 1, cwd: root, probe });
  writeFileSync(
    join(root, 'init-ancestry.mjs'),
    `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  const text = read(path, ...args);
  if (path !== '/proc/' + process.pid + '/stat') return text;
  return text.replace(/^(.*\\) \\S+ )\\d+/, (_, prefix) => prefix + '1');
};
syncBuiltinESMExports();
`,
  );
  const run = start(
    [
      'exec',
      'node',
      '--import=./init-ancestry.mjs',
      '--input-type=module',
      '-e',
      `
import assert from 'node:assert/strict';
import { acquireSlot } from './scripts/testing/heavy-slots.mjs';
const lease = await acquireSlot({ wait: false });
assert.equal(lease?.owner, 1);
lease.release();
`,
    ],
    { CAIRN_HEAVY_SLOT: '1', CAIRN_HEAVY_SLOT_OWNER: '1' },
  );
  assert.equal(await run.done, 0, run.output);
});

test('admission helper selects every e2e spec when it changes', () => {
  const result = selectSpecs({
    paths: ['scripts/testing/test-admission.mjs'],
    allSpecs: ['one.spec.ts', 'two.spec.ts'],
    workspace: () => () => null,
  });
  assert.equal(result.full, true);
  assert.deepEqual(result.selection, ['one.spec.ts', 'two.spec.ts']);
});

for (const kind of ['slot', 'ticket']) {
  test(`foreign namespace ${kind} stays live through its socket`, async (t) => {
    const { root, env, start } = fixture(t);
    const socket = join(root, 'probe.sock');
    const server = createServer((connection) => connection.end());
    await new Promise((done) => server.listen(socket, done));
    t.after(() => server.close());
    const dead = Number(deadPid(env));
    const path = join(
      env.CAIRN_HEAVY_SLOTS_DIR,
      kind === 'slot' ? 'slot-1.lock' : `queue-000000000000001-${String(dead).padStart(10, '0')}`,
    );
    writeFileSync(
      path,
      JSON.stringify({
        pid: dead,
        cwd: root,
        namespace: 'foreign',
        probe: socket,
        token: 'foreign',
      }),
    );
    writeFileSync(join(root, 'release'), 'go');
    const run = start(vitestArgs);
    await until(run);
    assert.equal(existsSync(join(root, 'started')), false);
    unlinkSync(path);
    assert.equal(await run.done, 0, run.output);
  });
}

test('local heavy-run guard allows one file, CI, mini-test and the explicit escape only', async () => {
  const mod = await import('./test-admission.mjs?guard');
  const vitestArgv = ['node', '/repo/node_modules/vitest/vitest.mjs', 'run'];
  assert.throws(
    () => mod.assertLocalTestRunAllowed('vitest', vitestArgv, { CI: '' }),
    /refuses a multi-file local run/,
  );
  assert.throws(
    () =>
      mod.assertLocalTestRunAllowed('vitest', [...vitestArgv, 'one.test.ts', 'two.test.ts'], {
        CI: '',
      }),
    /refuses a multi-file local run/,
  );
  assert.doesNotThrow(() =>
    mod.assertLocalTestRunAllowed('vitest', [...vitestArgv, 'one.test.ts'], { CI: '' }),
  );
  assert.doesNotThrow(() => mod.assertLocalTestRunAllowed('vitest', vitestArgv, { CI: 'true' }));
  assert.doesNotThrow(() =>
    mod.assertLocalTestRunAllowed('vitest', vitestArgv, { CI: '', CAIRN_MINI_TEST: '1' }),
  );
  assert.doesNotThrow(() =>
    mod.assertLocalTestRunAllowed('vitest', vitestArgv, { CI: '', CAIRN_LOCAL_HEAVY: '1' }),
  );

  const playwrightArgv = ['node', '/repo/node_modules/@playwright/test/cli.js', 'test'];
  assert.throws(
    () => mod.assertLocalTestRunAllowed('playwright', playwrightArgv, { CI: '' }),
    /Playwright refuses/,
  );
  assert.throws(
    () =>
      mod.assertLocalTestRunAllowed('playwright', playwrightArgv, {
        CI: '',
        CAIRN_LOCAL_HEAVY: '1',
      }),
    /Playwright refuses/,
  );
  assert.doesNotThrow(() =>
    mod.assertLocalTestRunAllowed('playwright', playwrightArgv, { CI: 'true' }),
  );
  assert.doesNotThrow(() =>
    mod.assertLocalTestRunAllowed('playwright', [...playwrightArgv, 'e2e/one.spec.ts'], { CI: '' }),
  );
  assert.doesNotThrow(() =>
    mod.assertLocalTestRunAllowed('playwright', [...playwrightArgv, '--list'], { CI: '' }),
  );
});

test('runner detection follows the pnpm shim target paths', async () => {
  const mod = await import('./test-admission.mjs?runner-paths');
  assert.equal(
    mod.isPlaywrightRunner(['node', '/repo/node_modules/.bin/../@playwright/test/cli.js']),
    true,
  );
  assert.equal(mod.isVitestRunner(['node', '/repo/node_modules/.bin/../vitest/vitest.mjs']), true);
});

test('a Playwright worker re-loading the config of a one-file run is not judged as a runner', async () => {
  const mod = await import('./test-admission.mjs?worker');
  const lib = '/repo/node_modules/.pnpm/playwright@1.63.0/node_modules/playwright/lib';
  for (const entry of [
    `${lib}/worker/workerProcessEntry.js`,
    `${lib}/loader/loaderProcessEntry.js`,
  ]) {
    assert.doesNotThrow(() =>
      mod.assertLocalTestRunAllowed('playwright', ['node', entry], { CI: '' }),
    );
  }
  assert.equal(
    mod.isPlaywrightRunner([
      'node',
      '/repo/node_modules/.pnpm/playwright@1.63.0/node_modules/playwright/cli.js',
    ]),
    true,
  );
});

test('every vitest project config and the Playwright config invoke the local heavy-run guard', () => {
  for (const file of [
    'vitest.config.ts',
    'apps/daemon/vitest.config.ts',
    'apps/server/vitest.config.ts',
    'apps/web/vitest.config.ts',
    'integration/vitest.config.ts',
    'packages/shared/vitest.config.ts',
    'eval/vitest.config.ts',
  ]) {
    assert.match(readFileSync(join(repo, file), 'utf8'), /assertLocalTestRunAllowed\('vitest'\)/);
  }
  assert.match(
    readFileSync(join(repo, 'apps/web/playwright.config.ts'), 'utf8'),
    /assertLocalTestRunAllowed\('playwright'\)/,
  );
});
