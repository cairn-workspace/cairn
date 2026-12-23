import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { allocateStackPorts } from '../../.agents/skills/verify-cairn/scripts/stack-record.mjs';
import * as heavySlots from './heavy-slots.mjs';
import {
  acquireSlot,
  cpuSaturationPercent,
  cpuUsagePercent,
  cpuUtilizationPercent,
  defaultSlotCount,
  foreignPortHolderReport,
  LIVE_STACK_POOL,
  probeAnswers,
  probePath,
  slotCount,
  slotLockDir,
  slotPortHolder,
  slotResources,
  slotWorkerBudget,
  unreachableProbeError,
} from './heavy-slots.mjs';
import { scrubGateEnv } from './scrub-git-env.mjs';
import { lightTestRun, selectedTestFiles } from './test-admission.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const moduleUrl = pathToFileURL(resolve('scripts/testing/heavy-slots.mjs')).href;
const cli = resolve('scripts/testing/heavy-slots.mjs');
const children = new Set();

test.afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  children.clear();
});

const capacities = new WeakMap();

function sandbox(slots) {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-slots-test-'));
  const env = {
    ...scrubGateEnv(),
    CAIRN_OWNED_MODE: 'group',
    CAIRN_HEAVY_SLOTS_DIR: join(dir, 'locks'),
    CAIRN_CPU_SATURATION_PERCENT: '0',
    PLACEMENT_MINI_HOST: '',
    PLACEMENT_MINI_CACHE_PATH: join(dir, 'mini-cache.json'),
    PLACEMENT_ALARM_STATE_PATH: join(dir, 'alarm-state.json'),
    TMPDIR: join(dir, 'tmp'),
  };
  capacities.set(env, slots);
  mkdirSync(env.TMPDIR, { recursive: true });
  delete env.CI;
  delete env.CAIRN_HEAVY_SLOT;
  delete env.CAIRN_HEAVY_SLOT_OWNER;
  delete env.CAIRN_HEAVY_GATE_BYPASS;
  delete env.E2E_PORT;
  return { dir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function watch(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const watched = {
    child,
    out: '',
    err: '',
    closed: false,
    exited: new Promise((done) =>
      child.on('close', (code) => {
        watched.closed = true;
        done(code);
      }),
    ),
  };
  child.stdout.on('data', (chunk) => {
    watched.out += chunk;
  });
  child.stderr.on('data', (chunk) => {
    watched.err += chunk;
  });
  return watched;
}

async function until(watched, stream, pattern, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (!pattern.test(watched[stream])) {
    if (watched.closed || Date.now() > deadline)
      assert.fail(
        `${pattern} never appeared on ${stream} (exit ${watched.child.exitCode}, signal ${watched.child.signalCode}): ${watched.out}${watched.err}`,
      );
    await sleep(20);
  }
}

const capacityOf = (env) => capacities.get(env) ?? defaultSlotCount();

const admit = (options = {}) =>
  acquireSlot({
    ...options,
    pool: options.pool ?? { defaultCount: capacityOf(options.env ?? process.env) },
  });

const pinSingleSlot = (file) => {
  const source = readFileSync(file, 'utf8');
  const pinned = source.replace(
    'const CORES_PER_BUDGET_UNIT = 2;',
    'const CORES_PER_BUDGET_UNIT = 4096;',
  );
  assert.notEqual(pinned, source, `${file} still states the cores per budget unit`);
  writeFileSync(file, pinned);
};

const startSquatter = (env, cwd) =>
  watch(
    process.execPath,
    [
      '-e',
      `require('node:net')
        .createServer(() => {})
        .listen(0, '127.0.0.1', function () { console.log('SQUATTER-READY ' + this.address().port); })
        .on('error', (error) => {
          console.log('SQUATTER-ERROR ' + error.code);
          process.exit(3);
        });
      setInterval(() => {}, 1000);`,
    ],
    { env, cwd },
  );

const startHolder = (env, { wait = true, lingerMs = 60_000, capacity = capacityOf(env) } = {}) =>
  watch(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireSlot } from ${JSON.stringify(moduleUrl)};
if (process.env.START_GATE) console.log('READY');
while (process.env.START_GATE && !existsSync(process.env.START_GATE)) await sleep(20);
const lease = await acquireSlot({ env: process.env, wait: ${wait}, pool: { defaultCount: ${capacity} } });
console.log(lease ? 'SLOT ' + lease.slot : 'NONE');
while (process.env.START_GATE && !existsSync(process.env.START_GATE + '.release')) await sleep(20);
setTimeout(() => process.exit(0), ${lingerMs});
`,
    ],
    { env },
  );

const fillSlots = async (env) => {
  const holders = Array.from({ length: defaultSlotCount() }, () =>
    startHolder(env, { capacity: defaultSlotCount() }),
  );
  await Promise.all(holders.map((holder) => until(holder, 'out', /SLOT \d/)));
  return holders;
};

test('an overridden TMPDIR on macOS does not move the shared lock directory', () => {
  const failed = () => ({ status: 71, stdout: '' });
  assert.equal(
    slotLockDir({ TMPDIR: '/private/tmp/sandbox-override' }, 'darwin', () => ({
      status: 0,
      stdout: '/var/folders/ab/T/\n',
    })),
    '/var/folders/ab/T/cairn-heavy-slots',
  );
  assert.throws(
    () => slotLockDir({ TMPDIR: '/private/tmp/sandbox-override' }, 'darwin', failed),
    /set CAIRN_HEAVY_SLOTS_DIR/,
  );
  assert.equal(slotLockDir({}, 'darwin', failed), join(tmpdir(), 'cairn-heavy-slots'));
  assert.equal(
    slotLockDir({ TMPDIR: '/x', CAIRN_HEAVY_SLOTS_DIR: '/locks' }, 'darwin', failed),
    '/locks',
  );
  assert.equal(slotLockDir({ TMPDIR: '/x' }, 'linux'), join(tmpdir(), 'cairn-heavy-slots'));
});

test('slot budget scales with cores and total memory with no override', () => {
  const gib = 1024 ** 3;
  assert.equal(defaultSlotCount(8, 16 * gib), 4);
  assert.equal(defaultSlotCount(16, 32 * gib), 8);
  assert.equal(defaultSlotCount(6, 32 * gib), 3);
  assert.equal(defaultSlotCount(4, 8 * gib), 2);
  assert.equal(defaultSlotCount(2, 8 * gib), 1);
  assert.equal(defaultSlotCount(1, 4 * gib), 1);
  assert.equal(defaultSlotCount(8, 8 * gib), 2);
});

test('cpu utilisation comes from os.cpus() deltas, never from load average', async () => {
  assert.equal(cpuUsagePercent({ busy: 100, total: 400 }, { busy: 400, total: 1000 }), 50);
  assert.equal(cpuUsagePercent({ busy: 100, total: 400 }, { busy: 100, total: 400 }), 0);
  const sampled = await cpuUtilizationPercent({ sampleMs: 60 });
  assert.ok(sampled >= 0 && sampled <= 100, String(sampled));
  assert.deepEqual(cpuSaturationPercent({}), { percent: 90 });
  assert.deepEqual(cpuSaturationPercent({ CAIRN_CPU_SATURATION_PERCENT: '0' }), { percent: 0 });
  assert.deepEqual(cpuSaturationPercent({ CAIRN_CPU_SATURATION_PERCENT: '75.5' }), {
    percent: 75.5,
  });
  const bad = cpuSaturationPercent({ CAIRN_CPU_SATURATION_PERCENT: 'lots' });
  assert.equal(bad.percent, 90);
  assert.match(bad.warning, /CAIRN_CPU_SATURATION_PERCENT/);
});

test('a saturated cpu keeps a waiter queued until the machine drains', async () => {
  const { env, cleanup } = sandbox(1);
  const lines = [];
  const readings = [99, 99, 40];
  let lease;
  try {
    lease = await admit({
      env: { ...env, CAIRN_CPU_SATURATION_PERCENT: '90' },
      log: (line) => lines.push(line),
      cpuProbe: async () => readings.shift() ?? 40,
    });
    assert.ok(lease, lines.join('\n'));
    assert.equal(
      lines.filter((line) => /is at or above the 90% saturation limit/.test(line)).length,
      1,
      lines.join('\n'),
    );
    assert.match(lines.join('\n'), /cpu back to 40%, under the 90% saturation limit/);
    assert.deepEqual(readings, []);
  } finally {
    lease?.release();
    cleanup();
  }
});

test('a cpu saturation probe refuses a non-waiting admission and a disabled limit ignores it', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    assert.equal(
      await admit({
        env: { ...env, CAIRN_CPU_SATURATION_PERCENT: '90' },
        wait: false,
        cpuProbe: async () => 99,
      }),
      null,
    );
    const lease = await admit({
      env: { ...env, CAIRN_CPU_SATURATION_PERCENT: '0' },
      wait: false,
      cpuProbe: async () => 99,
    });
    assert.ok(lease);
    lease.release();
  } finally {
    cleanup();
  }
});

test('a cpu that stays saturated past the max wait starts anyway and says so', async () => {
  const { env, cleanup } = sandbox(1);
  const lines = [];
  let lease;
  try {
    lease = await admit({
      env: {
        ...env,
        CAIRN_CPU_SATURATION_PERCENT: '90',
        CAIRN_CPU_SATURATION_MAX_WAIT_MS: '1',
      },
      log: (line) => lines.push(line),
      cpuProbe: async () => 99,
    });
    assert.ok(lease);
    assert.match(lines.join('\n'), /starting anyway \(CAIRN_CPU_SATURATION_MAX_WAIT_MS=1\)/);
  } finally {
    lease?.release();
    cleanup();
  }
});

test('a lease caps its holder proportionally to its weight inside the machine budget', () => {
  const gib = 1024 ** 3;
  assert.equal(slotWorkerBudget(null), null);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 2 }, 8, 2, 16 * gib), 4);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 2 }, 16, 2, 32 * gib), 4);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 1 }, 8, 1, 16 * gib), 2);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 3 }, 8, 3, 16 * gib), 6);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 2 }, 4, 2, 8 * gib), 4);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 2 }, 2, 2, 8 * gib), 2);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 2 }, 1, 2, 4 * gib), 1);
});

test('only the explicit bypass flag skips admission, and it names itself in the log', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const holder = startHolder(env);
    await until(holder, 'out', /SLOT 1/);
    const bypassed = watch(
      process.execPath,
      [cli, 'run', '--', process.execPath, '-e', 'console.log("ran")'],
      { env: { ...env, CI: 'true', CAIRN_HEAVY_GATE_BYPASS: '1' } },
    );
    assert.equal(await bypassed.exited, 0, bypassed.err);
    assert.match(bypassed.out, /ran/);
    assert.match(bypassed.err, /BYPASS: CAIRN_HEAVY_GATE_BYPASS=1/);
    assert.doesNotMatch(bypassed.err, /queued, position/);
  } finally {
    cleanup();
  }
});

test('CI takes a slot unless it sets the bypass flag', async () => {
  const { dir, env, cleanup } = sandbox(1);
  const absent = join(dir, 'absent');
  try {
    const queued = watch(
      process.execPath,
      [cli, 'run', '--', process.execPath, '-e', 'console.log("ran")'],
      { env: { ...env, CI: 'true', CAIRN_HEAVY_SLOTS_DIR: absent } },
    );
    assert.equal(await queued.exited, 0, queued.err);
    assert.match(queued.err, /acquired slot 1\/\d+/);
    assert.equal(existsSync(join(absent, 'slot-1.lock')), false, 'released on exit');
    const kept = watch(
      process.execPath,
      [cli, 'run', '--', process.execPath, '-e', 'console.log("ran")'],
      {
        env: {
          ...env,
          CI: 'true',
          CAIRN_HEAVY_SLOTS_DIR: join(dir, 'bypassed'),
          CAIRN_HEAVY_GATE_BYPASS: 'true',
        },
      },
    );
    assert.equal(await kept.exited, 0, kept.err);
    assert.equal(
      existsSync(join(dir, 'bypassed')),
      false,
      'a bypassed CI run does not create the slot directory',
    );
  } finally {
    cleanup();
  }
});

test('each slot owns its own e2e port and build directory', () => {
  const one = slotResources(1, {});
  const two = slotResources(2, {});
  assert.equal(one.port, 8398);
  assert.notEqual(one.port, two.port);
  assert.notEqual(one.distDir, two.distDir);
  assert.match(one.distDir, /cairn-heavy-slot-1/);
  assert.equal(slotResources(2, { E2E_AFFECTED_PORT: '9000' }).port, 9000 + (two.port - one.port));
  assert.equal(slotResources(1, { E2E_PORT: '7777', E2E_AFFECTED_PORT: '9000' }).port, 7777);
  assert.equal(slotResources(2, { E2E_PORT: '7777' }).port, 7777 + (two.port - one.port));
});

test('slotPortHolder names the pid, cwd and command of whatever listens on the port', async () => {
  const { dir, env, cleanup } = sandbox(1);
  try {
    mkdirSync(join(dir, 'squatter'));
    const squatterCwd = realpathSync(join(dir, 'squatter'));
    const squatter = startSquatter(env, squatterCwd);
    await until(squatter, 'out', /SQUATTER-READY/);
    env.E2E_AFFECTED_PORT = squatter.out.match(/SQUATTER-READY (\d+)/)[1];
    const holder = slotPortHolder(Number(env.E2E_AFFECTED_PORT));
    assert.equal(holder.pid, squatter.child.pid);
    assert.equal(holder.cwd, squatterCwd);
    assert.match(holder.command, /node/);
  } finally {
    cleanup();
  }
});

test('foreignPortHolderReport accepts a free port and a holder from the same checkout', () => {
  const toplevel = '/repo/.claude/worktrees/mine';
  assert.equal(foreignPortHolderReport({ port: 8399, toplevel, holderOf: () => null }), null);
  assert.equal(
    foreignPortHolderReport({
      port: 8399,
      toplevel,
      holderOf: () => ({ pid: 7, cwd: `${toplevel}/apps/web`, command: 'node vite preview' }),
      toplevelOf: () => toplevel,
    }),
    null,
  );
});

test('foreignPortHolderReport names the pid, cwd and command of a holder from another checkout', () => {
  const report = foreignPortHolderReport({
    port: 8398,
    toplevel: '/repo/.claude/worktrees/mine',
    holderOf: () => ({
      pid: 4242,
      cwd: '/repo/.claude/worktrees/nice-faraday-984028/apps/web',
      command: 'node vite preview --port 8398',
    }),
    toplevelOf: () => '/repo/.claude/worktrees/nice-faraday-984028',
  });
  assert.match(report, /port 8398/);
  assert.match(report, /pid 4242/);
  assert.match(report, /cwd \/repo\/\.claude\/worktrees\/nice-faraday-984028\/apps\/web/);
  assert.match(report, /command node vite preview --port 8398/);
});

test('foreignPortHolderReport rejects a holder whose checkout cannot be resolved', () => {
  const unknownCwd = foreignPortHolderReport({
    port: 8399,
    toplevel: '/repo',
    holderOf: () => ({ pid: 9, cwd: undefined, command: undefined }),
  });
  assert.match(unknownCwd, /pid 9, cwd unknown/);
  const outsideGit = foreignPortHolderReport({
    port: 8399,
    toplevel: '/repo',
    holderOf: () => ({ pid: 9, cwd: '/tmp', command: 'python3 -m http.server' }),
    toplevelOf: () => undefined,
  });
  assert.match(outsideGit, /not a git checkout/);
  const neitherInGit = foreignPortHolderReport({
    port: 8399,
    toplevel: undefined,
    holderOf: () => ({ pid: 9, cwd: '/tmp', command: 'python3 -m http.server' }),
    toplevelOf: () => undefined,
  });
  assert.match(neitherInGit, /not a git checkout/);
});

test('waiters see their queue position and are served first-come first-served', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const holder = startHolder(env);
    await until(holder, 'out', /SLOT 1/);
    const first = startHolder(env);
    await until(first, 'err', /queued, position 1/);
    const second = startHolder(env);
    await until(second, 'err', /queued, position 2/);
    holder.child.kill('SIGKILL');
    await until(first, 'out', /SLOT 1/, 5_000);
    assert.doesNotMatch(second.out, /SLOT/);
    await until(second, 'err', /queued, position 2[\s\S]*queued, position 1/);
  } finally {
    cleanup();
  }
});

test('a queued waiter that can never use a free higher slot does not head-block the queue', async () => {
  const { env, cleanup } = sandbox(2);
  try {
    const holder = startHolder(env, { capacity: 1 });
    await until(holder, 'out', /SLOT 1/);
    const narrowWaiter = startHolder(env, { capacity: 1, lingerMs: 15_000 });
    await until(narrowWaiter, 'err', /queued, position 1/);
    const wideWaiter = startHolder(env, { capacity: 2, lingerMs: 15_000 });
    await until(wideWaiter, 'out', /SLOT 2/, 5_000);
    assert.doesNotMatch(narrowWaiter.out, /SLOT/);
    await until(narrowWaiter, 'err', /queued, position 1/);
  } finally {
    cleanup();
  }
});

test('kill -9 on the holder frees the slot for the queued process within 5 seconds', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const holder = startHolder(env);
    await until(holder, 'out', /SLOT 1/);
    const waiter = startHolder(env);
    await until(waiter, 'err', /queued, position/);
    const killedAt = Date.now();
    holder.child.kill('SIGKILL');
    await until(waiter, 'out', /SLOT 1/, 5_000);
    assert.ok(Date.now() - killedAt < 5_000);
  } finally {
    cleanup();
  }
});

test('a clean exit releases the slot too', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const holder = startHolder(env, { lingerMs: 200 });
    await until(holder, 'out', /SLOT 1/);
    const waiter = startHolder(env);
    await until(waiter, 'out', /SLOT 1/, 5_000);
  } finally {
    cleanup();
  }
});

test('simultaneous grabs for the last slot: exactly one wins, every round', async () => {
  const { dir, env, cleanup } = sandbox(1);
  try {
    for (let round = 0; round < 6; round++) {
      const gate = join(dir, `go-${round}`);
      const roundEnv = {
        ...env,
        CAIRN_HEAVY_SLOTS_DIR: join(dir, `locks-${round}`),
        START_GATE: gate,
      };
      const racers = Array.from({ length: 8 }, () =>
        startHolder(roundEnv, { wait: false, lingerMs: 0, capacity: 1 }),
      );
      await Promise.all(racers.map((racer) => until(racer, 'out', /READY/)));
      writeFileSync(gate, '');
      await Promise.all(racers.map((racer) => until(racer, 'out', /SLOT 1|NONE/)));
      writeFileSync(`${gate}.release`, '');
      assert.deepEqual(await Promise.all(racers.map((racer) => racer.exited)), Array(8).fill(0));
      const winners = racers.filter((racer) => /SLOT 1/.test(racer.out));
      const losers = racers.filter((racer) => /NONE/.test(racer.out));
      assert.equal(winners.length, 1, `round ${round}: ${racers.map((r) => r.out).join('|')}`);
      assert.equal(losers.length, 7, `round ${round}`);
    }
  } finally {
    cleanup();
  }
});

test('simultaneous reclaim of one dead holder: exactly one process inherits the slot', async () => {
  const { dir, env, cleanup } = sandbox(1);
  try {
    for (let round = 0; round < 6; round++) {
      const locks = join(dir, `locks-${round}`);
      const gate = join(dir, `go-${round}`);
      mkdirSync(locks, { recursive: true });
      const roundEnv = { ...env, CAIRN_HEAVY_SLOTS_DIR: locks, START_GATE: gate };
      const dead = spawnSync(
        process.execPath,
        [
          '-e',
          'process.stdout.write(JSON.stringify({pid: process.pid, slots: process.env.CAIRN_HEAVY_SLOTS_DIR}))',
        ],
        {
          encoding: 'utf8',
          env: roundEnv,
        },
      ).stdout;
      const probe = JSON.parse(dead);
      assert.equal(probe.slots, locks);
      writeFileSync(join(locks, 'slot-1.lock'), JSON.stringify({ pid: probe.pid }));
      const racers = Array.from({ length: 8 }, () =>
        startHolder(roundEnv, { wait: false, lingerMs: 0, capacity: 1 }),
      );
      await Promise.all(racers.map((racer) => until(racer, 'out', /READY/)));
      writeFileSync(gate, '');
      await Promise.all(racers.map((racer) => until(racer, 'out', /SLOT 1|NONE/)));
      writeFileSync(`${gate}.release`, '');
      assert.deepEqual(await Promise.all(racers.map((racer) => racer.exited)), Array(8).fill(0));
      const winners = racers.filter((racer) => /SLOT 1/.test(racer.out));
      assert.equal(
        winners.length,
        1,
        `round ${round}: ${racers.map((r) => r.out + r.err).join('|')}`,
      );
    }
  } finally {
    cleanup();
  }
});

test('two killed holders and several waiters: stale entries are reclaimed without double grants', async () => {
  const { env, cleanup } = sandbox(2);
  try {
    const holders = [startHolder(env), startHolder(env)];
    await Promise.all(holders.map((holder) => until(holder, 'out', /SLOT \d/)));
    const waiters = Array.from({ length: 4 }, () => startHolder(env, { lingerMs: 1_500 }));
    await Promise.all(waiters.map((waiter) => until(waiter, 'err', /queued, position/)));
    for (const holder of holders) holder.child.kill('SIGKILL');
    await Promise.all(waiters.map((waiter) => until(waiter, 'out', /SLOT \d/, 40_000)));
    const early = waiters.map((waiter) => waiter.out.match(/SLOT (\d)/)[1]);
    assert.equal(new Set(early).size, 2, `only two slots exist, saw ${early}`);
  } finally {
    cleanup();
  }
});

const UNTIL_REFUSED = `
  const { createConnection } = require('node:net');
  const attempt = () => {
    const connection = createConnection(process.argv[1]);
    connection.once('connect', () => {
      connection.destroy();
      setTimeout(attempt, 5);
    });
    connection.once('error', () => process.exit(0));
  };
  attempt();
`;

test('a probe whose listener closes before accepting it reads as gone', {
  skip: process.platform !== 'linux',
}, async () => {
  const { dir, cleanup } = sandbox(1);
  try {
    const probe = join(dir, 'probe.sock');
    const listener = watch(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(probe)}, () => {
          process.stdout.write('READY');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        });`,
    ]);
    await until(listener, 'out', /READY/);
    const answer = probeAnswers(probe);
    listener.child.kill('SIGKILL');
    execFileSync(process.execPath, ['-e', UNTIL_REFUSED, probe]);
    assert.equal(await answer, false);
  } finally {
    cleanup();
  }
});

test('a holder too busy to accept its probe still reads as alive', {
  skip: process.platform !== 'linux',
}, async () => {
  const { dir, cleanup } = sandbox(1);
  const queued = [];
  try {
    const probe = join(dir, 'busy.sock');
    const listener = watch(process.execPath, [
      '-e',
      `require('node:net').createServer().listen({ path: ${JSON.stringify(probe)}, backlog: 1 }, () => {
          process.stdout.write('READY');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        });`,
    ]);
    await until(listener, 'out', /READY/);
    let full = false;
    while (!full && queued.length < 64) {
      full = await new Promise((done) => {
        const connection = createConnection(probe);
        queued.push(connection);
        connection.once('connect', () => done(false));
        connection.once('error', (error) => done(error.code === 'EAGAIN'));
      });
    }
    assert.equal(full, true, 'the listen backlog never filled');
    assert.equal(await probeAnswers(probe), true);
    listener.child.kill('SIGKILL');
  } finally {
    for (const connection of queued) connection.destroy();
    cleanup();
  }
});

function bindableSocketDir() {
  return makeTestTempDir('hs-', '/tmp');
}

async function droppedSocket(path) {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(path, done);
  });
  await new Promise((done) => server.close(done));
  return path;
}

function deadPid() {
  const out = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  }).stdout;
  return Number(out);
}

test('probe connect errors a listener could never have answered mark the holder dead', () => {
  for (const code of ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EINVAL', 'ENAMETOOLONG'])
    assert.equal(unreachableProbeError({ code }), true, code);
  for (const code of ['EMFILE', 'EPERM', 'EACCES', 'ENOTSOCK'])
    assert.equal(unreachableProbeError({ code }), false, code);
});

test('a lock directory deeper than the unix socket limit still gets a short probe path', async () => {
  const { env, cleanup } = sandbox(1);
  env.CAIRN_HEAVY_SLOTS_DIR = join(env.CAIRN_HEAVY_SLOTS_DIR, 'a'.repeat(60), 'b'.repeat(60));
  try {
    const locks = env.CAIRN_HEAVY_SLOTS_DIR;
    const holder = startHolder(env, { lingerMs: 200 });
    await until(holder, 'out', /SLOT 1/);
    const record = JSON.parse(readFileSync(join(locks, 'slot-1.lock'), 'utf8'));
    assert.equal(record.probe, probePath(record.token, env.TMPDIR));
    assert.ok(record.probe.length <= 100, record.probe);
    await holder.exited;
  } finally {
    cleanup();
  }
});

test('the liveness probe socket lives under the os tmpdir, bounded in length', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const locks = env.CAIRN_HEAVY_SLOTS_DIR;
    const holder = startHolder(env, { lingerMs: 200 });
    await until(holder, 'out', /SLOT 1/);
    const record = JSON.parse(readFileSync(join(locks, 'slot-1.lock'), 'utf8'));
    assert.equal(record.probe, probePath(record.token, env.TMPDIR));
    assert.match(record.probe, /cairn-heavy-[a-f0-9]+\.sock$/);
    assert.ok(record.probe.length <= 100, record.probe);
    await holder.exited;
    assert.equal(existsSync(record.probe), false);
  } finally {
    cleanup();
  }
});

test('a dead holder whose probe sits in the locks dir is reclaimed and its socket cleaned', async () => {
  const { env, cleanup } = sandbox(1);
  const sockets = bindableSocketDir();
  try {
    env.CAIRN_HEAVY_SLOTS_DIR = join(sockets, 'locks');
    const locks = env.CAIRN_HEAVY_SLOTS_DIR;
    mkdirSync(locks, { recursive: true });
    const token = randomUUID();
    const probe = await droppedSocket(join(locks, `cairn-heavy-${token}.sock`));
    writeFileSync(join(locks, 'slot-1.lock'), JSON.stringify({ pid: deadPid(), probe, token }));
    const next = startHolder(env);
    await until(next, 'out', /SLOT 1/);
    assert.equal(existsSync(probe), false);
  } finally {
    cleanup();
    releaseTestTempDir(sockets);
  }
});

test('a dead holder with a legacy /tmp probe path is reclaimed and its socket cleaned', async (t) => {
  const { env, cleanup } = sandbox(1);
  try {
    const locks = env.CAIRN_HEAVY_SLOTS_DIR;
    mkdirSync(locks, { recursive: true });
    const token = randomUUID();
    let probe;
    try {
      probe = await droppedSocket(join('/tmp', `cairn-heavy-${token}.sock`));
    } catch (error) {
      if (error.code === 'EPERM' || error.code === 'EACCES')
        return t.skip('this host forbids unix sockets under /tmp');
      throw error;
    }
    try {
      writeFileSync(join(locks, 'slot-1.lock'), JSON.stringify({ pid: deadPid(), probe, token }));
      const next = startHolder(env);
      await until(next, 'out', /SLOT 1/);
      assert.equal(existsSync(probe), false);
    } finally {
      rmSync(probe, { force: true });
    }
  } finally {
    cleanup();
  }
});

test('a holder whose probe cannot be reached and whose pid is dead is still reclaimed', async () => {
  const { env, cleanup } = sandbox(1);
  const sockets = bindableSocketDir();
  try {
    const locks = env.CAIRN_HEAVY_SLOTS_DIR;
    mkdirSync(locks, { recursive: true });
    const sealed = join(sockets, 'sealed');
    mkdirSync(sealed, { recursive: true });
    const token = randomUUID();
    await droppedSocket(join(sealed, `cairn-heavy-${token}.sock`));
    chmodSync(sealed, 0);
    try {
      writeFileSync(
        join(locks, 'slot-1.lock'),
        JSON.stringify({
          pid: deadPid(),
          probe: join(sealed, `cairn-heavy-${token}.sock`),
          token,
        }),
      );
      const next = startHolder(env);
      await until(next, 'out', /SLOT 1/);
    } finally {
      chmodSync(sealed, 0o700);
    }
  } finally {
    cleanup();
    releaseTestTempDir(sockets);
  }
});

test('a holder whose probe cannot be reached but whose pid lives keeps its slot', async () => {
  const { env, cleanup } = sandbox(1);
  const sockets = bindableSocketDir();
  try {
    const locks = env.CAIRN_HEAVY_SLOTS_DIR;
    mkdirSync(locks, { recursive: true });
    const sealed = join(sockets, 'sealed');
    mkdirSync(sealed, { recursive: true });
    const token = randomUUID();
    await droppedSocket(join(sealed, `cairn-heavy-${token}.sock`));
    chmodSync(sealed, 0);
    try {
      const live = watch(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env });
      writeFileSync(
        join(locks, 'slot-1.lock'),
        JSON.stringify({
          pid: live.child.pid,
          probe: join(sealed, `cairn-heavy-${token}.sock`),
          token,
        }),
      );
      const waiter = startHolder(env);
      await until(waiter, 'err', /queued, position 1/);
      assert.doesNotMatch(waiter.out, /SLOT/);
    } finally {
      chmodSync(sealed, 0o700);
    }
  } finally {
    cleanup();
    releaseTestTempDir(sockets);
  }
});

test('a planted probe path that is not a socket is reclaimed, not crashed', async () => {
  const { dir, env, cleanup } = sandbox(1);
  try {
    const locks = env.CAIRN_HEAVY_SLOTS_DIR;
    mkdirSync(locks, { recursive: true });
    const planted = join(dir, 'planted.sock');
    writeFileSync(planted, 'not a socket');
    const dead = spawnSync(process.execPath, ['-e', ''], { env });
    writeFileSync(
      join(locks, 'slot-1.lock'),
      JSON.stringify({ pid: dead.pid ?? 0x3fffffff, probe: planted, token: randomUUID() }),
    );
    const waiter = startHolder(env);
    await until(waiter, 'out', /SLOT 1/);
  } finally {
    cleanup();
  }
});

test('runs never exceed the machine capacity, and every run finishes', async () => {
  const { dir, env, cleanup } = sandbox(1);
  const capacity = defaultSlotCount();
  try {
    const events = join(dir, 'events.log');
    const job = `
      const { appendFileSync } = require('node:fs');
      appendFileSync(${JSON.stringify(events)}, 'start ' + process.pid + ' ' + Date.now() + '\\n');
      setTimeout(() => {
        appendFileSync(${JSON.stringify(events)}, 'end ' + process.pid + ' ' + Date.now() + '\\n');
      }, 600);
    `;
    const jobs = Array.from({ length: capacity * 2 }, () =>
      watch(process.execPath, [cli, 'run', '--', process.execPath, '-e', job], { env }),
    );
    const codes = await Promise.all(jobs.map((job) => job.exited));
    assert.deepEqual(
      codes,
      Array(capacity * 2).fill(0),
      jobs.map((job) => job.out + job.err).join('|'),
    );
    const starts = new Set();
    const marks = [];
    for (const line of readFileSync(events, 'utf8').trim().split('\n')) {
      const [kind, pid, at] = line.split(' ');
      if (kind === 'start') starts.add(pid);
      marks.push({ at: Number(at), delta: kind === 'start' ? 1 : -1 });
    }
    assert.equal(starts.size, capacity * 2);
    marks.sort((a, b) => a.at - b.at || a.delta - b.delta);
    let active = 0;
    let peak = 0;
    for (const mark of marks) {
      active += mark.delta;
      peak = Math.max(peak, active);
    }
    assert.ok(peak <= capacity, `peak of ${peak} runs exceeds the capacity of ${capacity}`);
  } finally {
    cleanup();
  }
});

test('test:changed waits for a slot before it starts Vitest', async () => {
  const { dir, env, cleanup } = sandbox(1);
  const repo = join(dir, 'repo-test-changed');
  try {
    mkdirSync(join(repo, 'apps/web/test'), { recursive: true });
    mkdirSync(join(repo, 'apps/server/test'), { recursive: true });
    mkdirSync(join(repo, 'scripts/testing'), { recursive: true });
    copyFileSync(
      'scripts/testing/test-changed.mjs',
      join(repo, 'scripts/testing/test-changed.mjs'),
    );
    copyFileSync('scripts/testing/heavy-slots.mjs', join(repo, 'scripts/testing/heavy-slots.mjs'));
    pinSingleSlot(join(repo, 'scripts/testing/heavy-slots.mjs'));
    copyFileSync(
      'scripts/testing/owned-process.mjs',
      join(repo, 'scripts/testing/owned-process.mjs'),
    );
    copyFileSync(
      'scripts/testing/test-admission.mjs',
      join(repo, 'scripts/testing/test-admission.mjs'),
    );
    symlinkSync(resolve('node_modules'), join(repo, 'node_modules'), 'dir');
    const git = (...args) =>
      execFileSync(
        'git',
        ['-c', 'user.name=heavy-slots-test', '-c', 'user.email=heavy@example.invalid', ...args],
        { cwd: repo, stdio: 'pipe' },
      );
    git('init');
    writeFileSync(join(repo, 'README.md'), 'first\n');
    writeFileSync(join(repo, 'apps/server/test/migration.test.ts'), 'migrateUpTo(http);\n');
    git('add', 'README.md', 'apps/server/test/migration.test.ts');
    git('commit', '-m', 'initial');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(join(repo, 'apps/web/test/probe.test.ts'), 'export {};\n');
    const holder = startHolder(env);
    await until(holder, 'out', /SLOT 1/);
    const changed = watch(process.execPath, ['scripts/testing/test-changed.mjs'], {
      cwd: repo,
      env,
    });
    await until(changed, 'err', /queued, position 1/);
    assert.match(changed.out, /test:changed: 1 file/);
    assert.doesNotMatch(changed.out + changed.err, /vitest/);
  } finally {
    cleanup();
  }
});

test('a run over a few named test files is light and never waits behind heavy work', async () => {
  const vitest = ['node', '/repo/node_modules/vitest/vitest.mjs', 'run'];
  assert.equal(lightTestRun([...vitest, 'apps/web/test/one.test.ts']), '1 test file');
  assert.equal(lightTestRun([...vitest, 'a.test.ts', 'b.test.ts', 'c.spec.tsx']), '3 test files');
  assert.deepEqual(
    selectedTestFiles([...vitest, '--project', 'web', 'apps/web/test/one.test.ts']),
    ['apps/web/test/one.test.ts'],
  );
  for (const argv of [
    vitest,
    [...vitest, '--project', 'web'],
    ['node', '/repo/node_modules/@playwright/test/cli.js', 'test', 'apps/web/e2e/one.spec.ts'],
    [...vitest, 'a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts'],
  ])
    assert.equal(lightTestRun(argv), null, argv.join(' '));

  const { dir, env, cleanup } = sandbox(1);
  const repo = join(dir, 'repo-light');
  try {
    mkdirSync(join(repo, 'scripts/testing'), { recursive: true });
    for (const file of ['test-admission.mjs', 'heavy-slots.mjs', 'owned-process.mjs'])
      copyFileSync(join('scripts/testing', file), join(repo, 'scripts/testing', file));
    symlinkSync(resolve('node_modules'), join(repo, 'node_modules'), 'dir');
    writeFileSync(
      join(repo, 'vitest.mjs'),
      `import { testRunWorkers } from './scripts/testing/test-admission.mjs';\nconsole.log('workers ' + String(await testRunWorkers()));\n`,
    );
    const holder = startHolder(env);
    await until(holder, 'out', /SLOT 1/);
    const light = watch(process.execPath, ['vitest.mjs', 'run', 'apps/web/test/one.test.ts'], {
      cwd: repo,
      env,
    });
    assert.equal(await light.exited, 0, light.err);
    assert.match(light.out, /workers undefined/);
    assert.match(light.err, /1 test file is light work; taking no slot/);
    assert.doesNotMatch(light.err, /queued, position/);
    assert.equal(existsSync(join(env.CAIRN_HEAVY_SLOTS_DIR, 'slot-1.lock')), true, 'still held');
  } finally {
    cleanup();
  }
});

test('a waiter names the lane, command and age of every holder and repeats while it waits', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const holder = startHolder(env);
    await until(holder, 'out', /SLOT 1/);
    const waiter = startHolder({ ...env, CAIRN_HEAVY_QUEUE_REPRINT_MS: '300' }, { capacity: 1 });
    await until(waiter, 'err', /queued, position 1 of 1 slot/);
    assert.match(waiter.err, new RegExp(`lane [^,]+, pid ${holder.child.pid}, `));
    assert.match(waiter.err, /node /);
    assert.match(waiter.err, /\ds old|\dm old|\dh\d\dm old/);
    await until(waiter, 'err', /still waiting/, 5_000);
    assert.equal(
      (waiter.err.match(/queued, position 1 of 1 slot/g) ?? []).length >= 2,
      true,
      waiter.err,
    );
  } finally {
    cleanup();
  }
});

test('run wrapper: at most the machine capacity runs at once, no slot twice, all pass', async () => {
  const { dir, env, cleanup } = sandbox(2);
  const capacity = defaultSlotCount();
  try {
    const events = join(dir, 'events.log');
    const job = `
      const { appendFileSync, readFileSync } = require('node:fs');
      appendFileSync(${JSON.stringify(events)}, 'start ' + process.env.CAIRN_HEAVY_SLOT + '\\n');
      const deadline = Date.now() + 4000;
      const poll = () => {
        const starts = readFileSync(${JSON.stringify(events)}, 'utf8').split('\\n').filter((line) => line.startsWith('start ')).length;
        if (starts >= ${capacity} || Date.now() >= deadline) {
          setTimeout(() => {
            appendFileSync(${JSON.stringify(events)}, 'end ' + process.env.CAIRN_HEAVY_SLOT + '\\n');
          }, 150);
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    `;
    const jobs = Array.from({ length: capacity * 2 }, () =>
      watch(process.execPath, [cli, 'run', '--', process.execPath, '-e', job], { env }),
    );
    const codes = await Promise.all(jobs.map((j) => j.exited));
    assert.deepEqual(codes, Array(capacity * 2).fill(0), jobs.map((j) => j.out + j.err).join('|'));
    const active = new Set();
    let peak = 0;
    for (const line of readFileSync(events, 'utf8').trim().split('\n')) {
      const [kind, slot] = line.split(' ');
      if (kind === 'start') {
        assert.ok(!active.has(slot), `slot ${slot} handed to two jobs at once`);
        active.add(slot);
      } else active.delete(slot);
      peak = Math.max(peak, active.size);
    }
    assert.equal(peak, capacity);
    assert.ok(
      jobs.filter((j) => /queued, position/.test(j.err)).length >= capacity,
      jobs.map((j) => j.err).join('|'),
    );
  } finally {
    cleanup();
  }
});

test('a run wrapper inside a holder reuses its slot instead of queueing behind itself', () => {
  const { env, cleanup } = sandbox(1);
  try {
    const result = spawnSync(
      process.execPath,
      [
        cli,
        'run',
        '--',
        process.execPath,
        cli,
        'run',
        '--',
        process.execPath,
        '-e',
        'console.log("inner")',
      ],
      { env, encoding: 'utf8', timeout: 40_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /inner/);
  } finally {
    cleanup();
  }
});

test('an inherited slot variable that no live process holds is ignored', () => {
  const { env, cleanup } = sandbox(1);
  try {
    const result = spawnSync(
      process.execPath,
      [
        cli,
        'run',
        '--',
        process.execPath,
        '-e',
        'console.log("slot=" + process.env.CAIRN_HEAVY_SLOT)',
      ],
      { env: { ...env, CAIRN_HEAVY_SLOT: '1' }, encoding: 'utf8', timeout: 40_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /slot=1/);
    assert.doesNotMatch(result.stderr, /queued, position/);
  } finally {
    cleanup();
  }
});

test('an inherited slot whose lock belongs to someone else is not reused', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    await fillSlots(env);
    const borrower = watch(
      process.execPath,
      [cli, 'run', '--', process.execPath, '-e', 'console.log("ran")'],
      { env: { ...env, CAIRN_HEAVY_SLOT: '1', CAIRN_HEAVY_SLOT_OWNER: String(process.pid) } },
    );
    await until(borrower, 'err', /queued, position 1/);
    assert.doesNotMatch(borrower.out, /ran/);
  } finally {
    cleanup();
  }
});

test('run wrapper passes the exit code through and frees the slot', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const failing = spawnSync(
      process.execPath,
      [cli, 'run', '--', process.execPath, '-e', 'process.exit(7)'],
      {
        env,
        encoding: 'utf8',
      },
    );
    assert.equal(failing.status, 7);
    const next = startHolder(env);
    await until(next, 'out', /SLOT 1/, 5_000);
  } finally {
    cleanup();
  }
});

test('e2e:affected queues for a slot, but a dry run never waits', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    await fillSlots(env);
    const spec = 'apps/web/e2e/dialog-viewport.spec.ts';
    const dry = spawnSync(
      process.execPath,
      ['scripts/testing/e2e-affected.mjs', '--dry-run', spec],
      {
        env,
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    assert.equal(dry.status, 0, dry.stderr);
    const queued = watch(process.execPath, ['scripts/testing/e2e-affected.mjs', spec], { env });
    await until(queued, 'err', /queued, position 1/);
    assert.doesNotMatch(queued.out + queued.err, /Running \d+ test/);
  } finally {
    cleanup();
  }
});

test('stale owner metadata cannot grant a second lease while the first run is alive', async () => {
  const { env, cleanup } = sandbox(1);
  try {
    const holder = startHolder(env, { capacity: 1 });
    await until(holder, 'out', /SLOT 1/);
    const dead = spawnSync(process.execPath, ['-p', 'process.pid'], { env, encoding: 'utf8' });
    assert.equal(dead.status, 0, dead.stderr);
    writeFileSync(
      join(env.CAIRN_HEAVY_SLOTS_DIR, 'slot-1.lock'),
      JSON.stringify({ pid: Number(dead.stdout) }),
    );
    const contender = startHolder(env, { wait: false, lingerMs: 0, capacity: 1 });
    assert.equal(await contender.exited, 0, contender.err);
    assert.match(contender.out, /NONE/);
  } finally {
    cleanup();
  }
});

test('repeated release preserves the guard inode and a later lease', () => {
  const { env, cleanup } = sandbox(1);
  try {
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { acquireSlot } from ${JSON.stringify(moduleUrl)};
const path = process.env.CAIRN_HEAVY_SLOTS_DIR + '/slot-1.lock.guard';
const first = await acquireSlot();
const inode = statSync(path).ino;
first.release();
first.release();
const second = await acquireSlot();
assert.equal(statSync(path).ino, inode);
first.release();
second.release();
`,
      ],
      { env, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
  } finally {
    cleanup();
  }
});

const launchScript = resolve('.agents/skills/verify-cairn/scripts/launch.mjs');

const startLiveStackHolder = (env) =>
  watch(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import { acquireSlot, LIVE_STACK_POOL } from ${JSON.stringify(moduleUrl)};
const lease = await acquireSlot({ env: process.env, pool: LIVE_STACK_POOL });
console.log(lease ? 'LIVE-SLOT ' + lease.slot : 'NONE');
setInterval(() => {}, 1000);
`,
    ],
    { env },
  );

function fakeStackRepo(dir, name) {
  const root = join(dir, name);
  const bin = join(root, 'bin');
  const skill = join(root, '.claude', 'skills', 'verify-cairn', 'scripts');
  mkdirSync(skill, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, 'apps', 'server'), { recursive: true });
  mkdirSync(join(root, 'apps', 'web', 'node_modules', 'vite', 'bin'), { recursive: true });
  symlinkSync(resolve('scripts'), join(root, 'scripts'));
  copyFileSync(launchScript, join(skill, 'launch.mjs'));
  copyFileSync(
    resolve('.agents/skills/verify-cairn/scripts/stack-record.mjs'),
    join(skill, 'stack-record.mjs'),
  );
  copyFileSync(
    resolve('.agents/skills/verify-cairn/scripts/hc-terminal-reaper.mjs'),
    join(skill, 'hc-terminal-reaper.mjs'),
  );
  writeFileSync(join(root, 'apps', 'server', 'package.json'), '{}\n');
  writeFileSync(join(root, 'apps', 'web', 'package.json'), '{}\n');
  writeFileSync(
    join(bin, 'pnpm'),
    `#!/usr/bin/env node
const http = require('node:http');
const server = http.createServer((req, res) => {
  const body = req.url === '/api/teams'
    ? [{ id: 'team-heavy' }]
    : { displayName: 'Owner', id: 'owner' };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => {
  if (process.env.FAKE_CRASH_AFTER_MS) {
    setTimeout(() => process.exit(3), Number(process.env.FAKE_CRASH_AFTER_MS));
  }
});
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
    res.end('<html></html>');
  })
  .listen(port, '127.0.0.1');
`,
  );
  chmodSync(join(root, 'apps', 'web', 'node_modules', 'vite', 'bin', 'vite.js'), 0o755);
  return {
    root,
    bin,
    runDir: join(root, '.claude', 'verify-run'),
    launch: join(skill, 'launch.mjs'),
  };
}

function stackEnv(env, repo, extra = {}) {
  return {
    ...env,
    PATH: `${repo.bin}:${env.PATH}`,
    VERIFY_REPO_ROOT: repo.root,
    VERIFY_IDLE_TIMEOUT_MS: '0',
    VERIFY_MAX_AGE_MS: '0',
    ...extra,
  };
}

async function recordOf(runDir, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(readFileSync(join(runDir, 'ports.json'), 'utf8'));
    } catch {
      await sleep(50);
    }
  }
  throw new Error(`no ports.json in ${runDir}`);
}

test('the live-stack pool reads its own count and defaults to one', () => {
  assert.equal(slotCount({}, 'CAIRN_LIVE_STACK_SLOTS', 1).count, 1);
  assert.equal(slotCount({ CAIRN_LIVE_STACK_SLOTS: '3' }, 'CAIRN_LIVE_STACK_SLOTS', 1).count, 3);
  assert.match(
    slotCount({ CAIRN_LIVE_STACK_SLOTS: 'x' }, 'CAIRN_LIVE_STACK_SLOTS', 1).warning,
    /CAIRN_LIVE_STACK_SLOTS/,
  );
});

test('a verify stack launch queues for the shared live-stack slot, refuses a port pin, and releases the slot on exit', async () => {
  const { dir, env, cleanup } = sandbox(1);
  try {
    const holder = startLiveStackHolder(env);
    await until(holder, 'out', /LIVE-SLOT 1/);
    const repo = fakeStackRepo(dir, 'queued');
    const pinned = watch(process.execPath, [repo.launch], {
      env: stackEnv(env, repo, {
        CAIRN_LIVE_STACK_SLOTS: '1',
        VERIFY_PORT: '8791',
        VERIFY_WEB_PORT: '5273',
      }),
    });
    assert.equal(await pinned.exited, 1, pinned.out + pinned.err);
    assert.match(pinned.err, /VERIFY_PORT=8791 is no longer read/);

    const launch = watch(process.execPath, [repo.launch], {
      env: stackEnv(env, repo, { CAIRN_LIVE_STACK_SLOTS: '1', FAKE_CRASH_AFTER_MS: '600' }),
    });
    await until(launch, 'err', /queued, position 1/);
    assert.match(launch.err, new RegExp(`lane [^,]+, pid ${holder.child.pid}, `));
    const slotFile = join(env.CAIRN_HEAVY_SLOTS_DIR, 'live-stack', 'slot-1.lock');
    assert.equal(existsSync(slotFile), true);
    holder.child.kill('SIGKILL');
    await until(launch, 'err', /acquired slot 1\/1/, 5_000);
    assert.equal(await launch.exited, 1, launch.out + launch.err);
    assert.equal(existsSync(slotFile), false);
  } finally {
    cleanup();
  }
});

test('acquireSlot works without python3 in PATH via proper-lockfile', () => {
  const { dir, env, cleanup } = sandbox(1);
  try {
    const emptyBin = join(dir, 'empty-bin');
    mkdirSync(emptyBin);
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
import assert from 'node:assert/strict';
import { acquireSlot } from ${JSON.stringify(moduleUrl)};
const strippedEnv = { ...process.env, PATH: ${JSON.stringify(emptyBin)} };
const first = await acquireSlot({ wait: false, count: 1, env: strippedEnv });
assert.ok(first);
const blocked = await acquireSlot({ wait: false, count: 1, env: strippedEnv });
assert.equal(blocked, null);
first.release();
const second = await acquireSlot({ wait: false, count: 1, env: strippedEnv });
assert.ok(second);
second.release();
`,
      ],
      { env, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
  } finally {
    cleanup();
  }
});

test('LIVE_STACK_POOL scales with defaultSlotCount and every launch allocates two distinct free ports', async () => {
  assert.equal(LIVE_STACK_POOL.defaultCount, defaultSlotCount());
  const first = await allocateStackPorts();
  const second = await allocateStackPorts();
  assert.notEqual(first.serverPort, first.webPort);
  assert.notEqual(second.serverPort, second.webPort);
  assert.notDeepEqual(first, second);
});

test('two verify stacks from two worktrees get different free ports, prevent RUN_DIR races, and clean ports.json on crash', async () => {
  const { dir, env, cleanup } = sandbox(2);
  try {
    const slotEnv = { ...env, CAIRN_LIVE_STACK_SLOTS: '2' };
    const first = fakeStackRepo(dir, 'first');
    const second = fakeStackRepo(dir, 'second');
    const launchIn = (repo, extra = {}) =>
      watch(process.execPath, [repo.launch], { env: stackEnv(slotEnv, repo, extra) });

    const firstLaunch = launchIn(first);
    const secondLaunch = launchIn(second);
    const [firstRecord, secondRecord] = await Promise.all([
      recordOf(first.runDir),
      recordOf(second.runDir),
    ]);
    assert.notEqual(firstRecord.serverPort, secondRecord.serverPort);
    assert.notEqual(firstRecord.webPort, secondRecord.webPort);
    assert.notEqual(firstRecord.stackId, secondRecord.stackId);
    assert.equal(firstRecord.teamId, 'team-heavy');
    assert.equal(secondRecord.teamId, 'team-heavy');
    assert.equal(firstRecord.worktree, realpathSync(first.root));
    assert.equal(secondRecord.worktree, realpathSync(second.root));
    assert.equal(existsSync(join(env.CAIRN_HEAVY_SLOTS_DIR, 'live-stack', 'slot-1.lock')), true);
    assert.equal(existsSync(join(env.CAIRN_HEAVY_SLOTS_DIR, 'live-stack', 'slot-2.lock')), true);

    const racing = launchIn(first);
    const raceCode = await Promise.race([racing.exited, sleep(15_000).then(() => 'timed-out')]);
    assert.equal(raceCode, 1);
    assert.match(racing.err, /already holds|already running/);
    assert.equal(existsSync(join(first.runDir, 'ports.json')), true);

    firstLaunch.child.kill('SIGTERM');
    assert.equal(await firstLaunch.exited, 0, firstLaunch.err);
    assert.equal(existsSync(join(first.runDir, 'ports.json')), false);
    assert.equal(existsSync(`${first.runDir}.lock`), false);
    const slotFiles = [1, 2].map((slot) =>
      join(env.CAIRN_HEAVY_SLOTS_DIR, 'live-stack', `slot-${slot}.lock`),
    );
    assert.equal(slotFiles.filter((file) => existsSync(file)).length, 1);

    const liveCrash = launchIn(first, { FAKE_CRASH_AFTER_MS: '3000' });
    await until(liveCrash, 'out', /verify stack ready/, 20_000);
    assert.equal(existsSync(join(first.runDir, 'ports.json')), true);
    const crashCode = await Promise.race([liveCrash.exited, sleep(20_000).then(() => 'timed-out')]);
    assert.equal(crashCode, 1, liveCrash.err);
    assert.equal(existsSync(join(first.runDir, 'ports.json')), false);
    assert.equal(existsSync(`${first.runDir}.lock`), false);
    assert.equal(slotFiles.filter((file) => existsSync(file)).length, 1);

    secondLaunch.child.kill('SIGTERM');
    assert.equal(await secondLaunch.exited, 0, secondLaunch.err);
    assert.equal(slotFiles.filter((file) => existsSync(file)).length, 0);
  } finally {
    cleanup();
  }
});

test('launch bounds default idle and max lifetimes, waitReady timeout, and clears ports.json on shutdown', () => {
  const source = readFileSync(launchScript, 'utf8');
  assert.match(source, /VERIFY_IDLE_TIMEOUT_MS \?\? '300000'/);
  assert.match(source, /VERIFY_MAX_AGE_MS \?\? '900000'/);
  assert.match(source, /waitReady\(`\$\{apiBase\}\/api\/user\/me`, 'server', 90_000\)/);
  assert.match(source, /allocateStackPorts/);
  assert.match(source, /rmSync\(portsFile, \{ force: true \}\)/);
  const sweepSource = readFileSync(
    resolve('.agents/skills/verify-cairn/scripts/drive-1136-stale-sweep.mjs'),
    'utf8',
  );
  assert.match(sweepSource, /requireStack/);
  assert.match(sweepSource, /const ports = stack\.record/);
});

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

test('budget scales with cores and memory and task weights match workload cost', () => {
  assert.equal(defaultSlotCount(6, 32 * GIB), 3);
  assert.equal(defaultSlotCount(8, 16 * GIB), 4);
  assert.equal(defaultSlotCount(8, 8 * GIB), 2);
  assert.equal(defaultSlotCount(16, 32 * GIB), 8);
  assert.equal(defaultSlotCount(4, 8 * GIB), 2);
  assert.equal(defaultSlotCount(1, 4 * GIB), 1);

  assert.equal(typeof heavySlots.taskWeight, 'function');
  assert.equal(heavySlots.taskWeight('desktop:build'), 1);
  assert.equal(heavySlots.taskWeight('test:changed'), 1);
  assert.equal(heavySlots.taskWeight('typecheck'), 1);
  assert.equal(heavySlots.taskWeight('vitest'), 2);
  assert.equal(heavySlots.taskWeight('prepush'), 2);
  assert.equal(heavySlots.taskWeight('playwright'), 3);
  assert.equal(heavySlots.taskWeight('desktop:pack'), 3);
  assert.equal(heavySlots.taskWeight(), 2);

  assert.equal(slotWorkerBudget({ slot: 1, weight: 1 }, 8, 1, 16 * GIB), 2);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 2 }, 8, 2, 16 * GIB), 4);
  assert.equal(slotWorkerBudget({ slot: 1, weight: 3 }, 8, 3, 16 * GIB), 6);
});

test('memory watermark reads macOS vm_stat reclaimable pages and blocks when free memory is low', async () => {
  assert.equal(typeof heavySlots.parseMacVmStat, 'function');
  assert.equal(typeof heavySlots.availableMemoryBytes, 'function');
  assert.equal(typeof heavySlots.minFreeMemoryBytes, 'function');

  const sampleVmStat = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               5000.',
    'Pages active:                           240000.',
    'Pages inactive:                         240000.',
    'Pages speculative:                        5000.',
    'Pages wired down:                       180000.',
    'Pages purgeable:                          1000.',
  ].join('\n');
  assert.equal(heavySlots.parseMacVmStat(sampleVmStat), (5000 + 240000 + 5000 + 1000) * 16384);
  assert.equal(
    heavySlots.availableMemoryBytes({
      platform: 'darwin',
      runVmStat: () => ({ status: 0, stdout: sampleVmStat }),
      fallback: () => 123,
    }),
    251_000 * 16384,
  );
  assert.equal(
    heavySlots.availableMemoryBytes({
      platform: 'linux',
      runVmStat: () => ({ status: 0, stdout: sampleVmStat }),
      fallback: () => 4 * GIB,
    }),
    4 * GIB,
  );

  const floor = heavySlots.minFreeMemoryBytes(3, 16 * GIB);
  assert.ok(floor >= 3 * GIB && floor <= 4 * GIB, `unexpected floor ${floor}`);

  const { env, cleanup } = sandbox(4);
  const lines = [];
  let lease;
  try {
    const blocked = await admit({
      env,
      wait: false,
      label: 'playwright',
      totalMemoryBytes: 16 * GIB,
      memProbe: async () => 512 * MIB,
    });
    assert.equal(blocked, null);

    const readings = [512 * MIB, 512 * MIB, 6 * GIB];
    lease = await admit({
      env: { ...env, CAIRN_CPU_SATURATION_PERCENT: '90' },
      label: 'playwright',
      totalMemoryBytes: 16 * GIB,
      cpuProbe: async () => 20,
      memProbe: async () => readings.shift() ?? 6 * GIB,
      log: (line) => lines.push(line),
    });
    assert.ok(lease, lines.join('\n'));
    assert.match(lines.join('\n'), /memory/i);
  } finally {
    lease?.release();
    cleanup();
  }
});

test('a live stack is admitted by measured memory with room for the stack itself, not by a halved count', async () => {
  const { env, cleanup } = sandbox(4);
  const leases = [];
  try {
    const pool = { ...LIVE_STACK_POOL, defaultCount: 4 };
    const tight = await acquireSlot({
      env,
      wait: false,
      pool,
      totalMemoryBytes: 32 * GIB,
      memProbe: async () => 3 * GIB,
    });
    assert.equal(tight, null);
    for (let i = 0; i < 3; i++) {
      const lease = await acquireSlot({
        env,
        wait: false,
        pool,
        totalMemoryBytes: 32 * GIB,
        memProbe: async () => 8 * GIB,
      });
      assert.ok(lease, `stack ${i + 1} refused with 8 GiB free`);
      leases.push(lease);
    }
  } finally {
    for (const lease of leases) lease.release();
    cleanup();
  }
});

test('weighted budget allows playwright plus desktop:build concurrently while blocking a second playwright', async () => {
  const { env, cleanup } = sandbox(4);
  let playwrightOne;
  let buildOne;
  let playwrightTwo;
  try {
    playwrightOne = await admit({ env, wait: false, label: 'playwright' });
    assert.ok(playwrightOne);
    assert.equal(playwrightOne.weight, 3);

    const competingPlaywright = await admit({ env, wait: false, label: 'playwright' });
    assert.equal(competingPlaywright, null);

    buildOne = await admit({ env, wait: false, label: 'desktop:build' });
    assert.ok(buildOne);
    assert.equal(buildOne.weight, 1);

    const blockedSmall = await admit({ env, wait: false, label: 'desktop:build' });
    assert.equal(blockedSmall, null);

    playwrightOne.release();
    playwrightOne = null;

    playwrightTwo = await admit({ env, wait: false, label: 'playwright' });
    assert.ok(playwrightTwo);
    assert.equal(playwrightTwo.weight, 3);
  } finally {
    playwrightOne?.release();
    buildOne?.release();
    playwrightTwo?.release();
    cleanup();
  }
});

test('weight-1 arrival backfills idle headroom behind a queued weight-3 waiter without starving weight-3 when budget opens', async () => {
  const { env, cleanup } = sandbox(4);
  let holder;
  let smallWaiter;
  let heavyWaiter;
  let midWaiter;
  try {
    holder = await admit({ env, wait: false, label: 'vitest' });
    assert.ok(holder);

    const startLabeledWaiter = (label) =>
      watch(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
import { acquireSlot } from ${JSON.stringify(moduleUrl)};
const lease = await acquireSlot({ env: process.env, wait: true, pool: { defaultCount: 4 }, label: ${JSON.stringify(label)} });
console.log('ACQUIRED ' + lease.slot + ' ' + lease.weight);
setTimeout(() => process.exit(0), 10_000);
`,
        ],
        { env },
      );

    heavyWaiter = startLabeledWaiter('playwright');
    await until(heavyWaiter, 'err', /queued, position 1/);

    smallWaiter = startLabeledWaiter('desktop:build');
    await until(smallWaiter, 'out', /ACQUIRED \d 1/, 5_000);
    assert.doesNotMatch(heavyWaiter.out, /ACQUIRED/);

    holder.release();
    holder = null;
    await until(heavyWaiter, 'out', /ACQUIRED \d 3/, 5_000);
    heavyWaiter.child.kill('SIGKILL');
    smallWaiter.child.kill('SIGKILL');
    await Promise.all([heavyWaiter.exited, smallWaiter.exited]);

    const memEnv = { ...env, CAIRN_CPU_SATURATION_PERCENT: '90' };
    const startMemWaiter = (label, freeBytes) =>
      watch(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
import { acquireSlot } from ${JSON.stringify(moduleUrl)};
const lease = await acquireSlot({
  env: process.env,
  wait: true,
  pool: { defaultCount: 4 },
  label: ${JSON.stringify(label)},
  totalMemoryBytes: ${16 * GIB},
  cpuProbe: async () => 10,
  memProbe: async () => ${freeBytes},
});
console.log('ACQUIRED ' + lease.slot + ' ' + lease.weight);
setTimeout(() => process.exit(0), 10_000);
`,
        ],
        { env: memEnv },
      );

    heavyWaiter = startMemWaiter('playwright', Math.round(3.1 * GIB));
    await until(heavyWaiter, 'err', /available memory/);
    midWaiter = startMemWaiter('vitest', Math.round(3.1 * GIB));
    await until(midWaiter, 'out', /ACQUIRED \d 2/, 5_000);
    assert.doesNotMatch(heavyWaiter.out, /ACQUIRED/);
  } finally {
    holder?.release();
    heavyWaiter?.child.kill('SIGKILL');
    smallWaiter?.child.kill('SIGKILL');
    midWaiter?.child.kill('SIGKILL');
    cleanup();
  }
});

test('isSpillableCommand broadens spill to pnpm/vite build, node --test, slice-check, and single-spec playwright', () => {
  const { dir, cleanup } = sandbox(1);
  try {
    const wt = join(dir, '.claude', 'worktrees', 's191-test');
    mkdirSync(wt, { recursive: true });
    const fakeMini = join(dir, 'mini-run.sh');
    writeFileSync(fakeMini, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const env = { ...process.env, CAIRN_MINI_RUN: fakeMini };
    assert.equal(heavySlots.isSpillableCommand(['pnpm', 'build'], env, wt), true);
    assert.equal(heavySlots.isSpillableCommand(['vite', 'build'], env, wt), true);
    assert.equal(
      heavySlots.isSpillableCommand(
        ['node', '--test', 'scripts/ops/deploy/placement.test.mjs'],
        env,
        wt,
      ),
      true,
    );
    assert.equal(
      heavySlots.isSpillableCommand(
        ['node', '/home/alice/cairn-handoff/overnight-2026-12-10/bin/slice-check.mjs'],
        env,
        wt,
      ),
      true,
    );
    assert.equal(
      heavySlots.isSpillableCommand(
        ['playwright', 'test', 'apps/web/e2e/threads.spec.ts'],
        env,
        wt,
      ),
      true,
    );
    assert.equal(heavySlots.isSpillableCommand(['playwright', 'test'], env, wt), false);
    assert.equal(
      heavySlots.isSpillableCommand(['node', 'scripts/testing/e2e-affected.mjs'], env, wt),
      false,
    );
  } finally {
    cleanup();
  }
});

test('darwin disables default mini spill and placement unless CAIRN_MINI_RUN is set', async () => {
  const { dir, cleanup } = sandbox(1);
  try {
    const wt = join(dir, '.claude', 'worktrees', 's291-darwin');
    mkdirSync(wt, { recursive: true });
    const fakeMini = join(dir, 'mini-run.sh');
    writeFileSync(fakeMini, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const envWithoutOverride = { ...process.env };
    delete envWithoutOverride.CAIRN_MINI_RUN;
    delete envWithoutOverride.CAIRN_DISABLE_PLACEMENT;
    assert.equal(heavySlots.resolveMiniRunPath(envWithoutOverride, 'darwin'), '');
    assert.equal(
      heavySlots.isSpillableCommand(['vitest', 'run'], envWithoutOverride, wt, 'darwin'),
      false,
    );
    assert.equal(
      await heavySlots.evaluatePlacement({
        env: envWithoutOverride,
        jobKind: 'e2e',
        canSpill: false,
        platform: 'darwin',
      }),
      null,
    );
    const envWithOverride = { ...envWithoutOverride, CAIRN_MINI_RUN: fakeMini };
    assert.equal(
      heavySlots.isSpillableCommand(['vitest', 'run'], envWithOverride, wt, 'darwin'),
      true,
    );
  } finally {
    cleanup();
  }
});
