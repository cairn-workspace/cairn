import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeMachineBudget,
  countActiveLockSlots,
  countActiveMiniLockSlots,
  DEFAULT_ALARM_SUSTAIN_MS,
  DEFAULT_MINI_CACHE_TTL_MS,
  DEFAULT_TW_DEV_PROD_RESERVE_MB,
  evaluateAlarmState,
  findRunawayTestRunners,
  findStaleMiniWorktrees,
  isMachineHealthy,
  parseMacProbeOutput,
  parseProcMeminfo,
  pickPlacementTarget,
  probeMacMini,
  probeMacMiniCached,
  recordPlacementMetric,
  runStressDrill,
  summarizePlacementMetrics,
  syncAlarmState,
} from './placement.mjs';

test('computeMachineBudget excludes prodReserveMb on tw-dev vs macmini', () => {
  const twDevBudget = computeMachineBudget({
    cores: 8,
    totalMemMb: 32768,
    prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
    jobMemMb: 4096,
  });

  assert.equal(twDevBudget.usableMemMb, 28672);
  assert.equal(twDevBudget.memSlots, 7);
  assert.equal(twDevBudget.coreSlots, 4);
  assert.equal(twDevBudget.maxSlots, 4);
  assert.equal(twDevBudget.minFreeMb, Math.ceil(32768 * 0.15));

  const macMiniBudget = computeMachineBudget({
    cores: 10,
    totalMemMb: 16384,
    prodReserveMb: 0,
    jobMemMb: 4096,
  });

  assert.equal(macMiniBudget.usableMemMb, 16384);
  assert.equal(macMiniBudget.memSlots, 4);
  assert.equal(macMiniBudget.coreSlots, 5);
  assert.equal(macMiniBudget.maxSlots, 4);
  assert.equal(macMiniBudget.minFreeMb, Math.ceil(16384 * 0.15));
});

test('pickPlacementTarget routes to macmini when tw-dev load is high and mini is idle', () => {
  const decision = pickPlacementTarget({
    jobKind: 'vitest',
    canSpillToMini: true,
    machines: [
      {
        name: 'tw-dev',
        cores: 8,
        totalMemMb: 32768,
        freeMemMb: 18000,
        load1: 12.0,
        prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
        runningSlots: 2,
      },
      {
        name: 'macmini',
        cores: 10,
        totalMemMb: 16384,
        freeMemMb: 12000,
        load1: 1.8,
        prodReserveMb: 0,
        runningSlots: 0,
      },
    ],
  });

  assert.equal(decision.target, 'macmini');
  assert.equal(decision.scores.macmini.eligible, true);
});

test('pickPlacementTarget returns wait when both machines are over budget', () => {
  const decision = pickPlacementTarget({
    jobKind: 'e2e',
    canSpillToMini: true,
    machines: [
      {
        name: 'tw-dev',
        cores: 8,
        totalMemMb: 32768,
        freeMemMb: 4000,
        load1: 14.0,
        prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
        runningSlots: 4,
      },
      {
        name: 'macmini',
        cores: 10,
        totalMemMb: 16384,
        freeMemMb: 2000,
        load1: 16.0,
        prodReserveMb: 0,
        runningSlots: 4,
      },
    ],
  });

  assert.equal(decision.target, 'wait');
  assert.match(decision.reason, /^all_machines_over_budget/);
});

test('evaluateAlarmState stops admission after 5m breach and clears on recovery', () => {
  const startMs = 1_700_000_000_000;
  const badSample = { freeMemMb: 3000, totalMemMb: 32768, load1: 15.0, cores: 8 };
  const okSample = { freeMemMb: 20000, totalMemMb: 32768, load1: 2.0, cores: 8 };

  const first = evaluateAlarmState({
    prevState: {},
    machine: 'tw-dev',
    sample: badSample,
    nowMs: startMs,
  });
  assert.equal(first.breached, true);
  assert.equal(first.alarm, false);
  assert.equal(first.admit, true);

  const sustained = evaluateAlarmState({
    prevState: first.state,
    machine: 'tw-dev',
    sample: badSample,
    nowMs: startMs + DEFAULT_ALARM_SUSTAIN_MS,
  });
  assert.equal(sustained.alarm, true);
  assert.equal(sustained.admit, false);

  const recovered = evaluateAlarmState({
    prevState: sustained.state,
    machine: 'tw-dev',
    sample: okSample,
    nowMs: startMs + DEFAULT_ALARM_SUSTAIN_MS + 60_000,
  });
  assert.equal(recovered.breached, false);
  assert.equal(recovered.alarm, false);
  assert.equal(recovered.admit, true);
});

test('recordPlacementMetric and summarizePlacementMetrics aggregate peak load, min free mem, and wait', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-metrics-'));
  const metricsPath = path.join(dir, 'metrics.jsonl');
  const baseTs = 1_700_000_000_000;

  recordPlacementMetric(metricsPath, {
    ts: baseTs + 1000,
    target: 'tw-dev',
    waitMs: 500,
    twDevLoad: 4.5,
    twDevFreeMb: 20000,
    miniLoad: 1.2,
    miniFreeMb: 12000,
    alarmTriggered: false,
  });
  recordPlacementMetric(metricsPath, {
    ts: baseTs + 2000,
    target: 'macmini',
    waitMs: 4200,
    twDevLoad: 11.2,
    twDevFreeMb: 14000,
    miniLoad: 3.8,
    miniFreeMb: 9500,
    alarmTriggered: true,
  });

  const summary = summarizePlacementMetrics(metricsPath, baseTs);
  assert.equal(summary.totalEvents, 2);
  assert.equal(summary.dispatchedCounts['tw-dev'], 1);
  assert.equal(summary.dispatchedCounts.macmini, 1);
  assert.equal(summary.longestQueueWaitMs, 4200);
  assert.equal(summary.alarmCount, 1);
  assert.equal(summary.machines['tw-dev'].peakLoad, 11.2);
  assert.equal(summary.machines['tw-dev'].minFreeMb, 14000);
  assert.equal(summary.machines.macmini.peakLoad, 3.8);
  assert.equal(summary.machines.macmini.minFreeMb, 9500);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseProcMeminfo, parseMacProbeOutput, isMachineHealthy, and runStressDrill work end to end', async () => {
  const mem = parseProcMeminfo('MemTotal:       32869376 kB\nMemAvailable:   24576000 kB\n');
  assert.equal(mem.totalMemMb, 32099);
  assert.equal(mem.freeMemMb, 24000);

  const mac = parseMacProbeOutput(
    [
      '10',
      String(16 * 1024 * 1024 * 1024),
      '{ 1.80 1.65 1.50 }',
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free: 200000.',
      'Pages inactive: 300000.',
      'Pages speculative: 10000.',
    ].join('\n'),
  );
  assert.equal(mac.cores, 10);
  assert.equal(mac.totalMemMb, 16384);
  assert.equal(mac.load1, 1.8);
  assert.equal(mac.available, true);

  assert.equal(
    isMachineHealthy({ freeMemMb: 20000, totalMemMb: 32768, load1: 4.0, cores: 8 }).healthy,
    true,
  );

  const drill = await runStressDrill({
    lanes: 6,
    jobKind: 'vitest',
    checkProdHealth: async () => 200,
  });
  assert.equal(drill.passed, true);
  assert.equal(drill.spreadAcrossBoth, true);
  assert.equal(drill.twDevFreeAbove20Pct, true);
  assert.equal(drill.prodHealthStatus, 200);
});

test('syncAlarmState persists breach state and fires newlyTriggered only on false->true transition', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-alarm-'));
  const alarmStatePath = path.join(dir, 'alarm.json');
  const startMs = 1_700_000_000_000;
  const badTw = {
    name: 'tw-dev',
    cores: 8,
    totalMemMb: 32768,
    freeMemMb: 18000,
    load1: 20.0,
    available: true,
  };
  const okMini = {
    name: 'macmini',
    cores: 10,
    totalMemMb: 16384,
    freeMemMb: 10000,
    load1: 1.2,
    available: true,
  };

  const first = syncAlarmState({ alarmStatePath, twDev: badTw, mini: okMini, nowMs: startMs });
  assert.equal(first.alarmTriggered, false);
  assert.equal(first.newlyTriggered.length, 0);
  assert.equal(fs.existsSync(alarmStatePath), true);

  const second = syncAlarmState({
    alarmStatePath,
    twDev: badTw,
    mini: okMini,
    nowMs: startMs + DEFAULT_ALARM_SUSTAIN_MS,
  });
  assert.equal(second.alarmTriggered, true);
  assert.equal(second.state['tw-dev'].admit, false);
  assert.deepEqual(
    second.newlyTriggered.map((a) => a.machine),
    ['tw-dev'],
  );

  const third = syncAlarmState({
    alarmStatePath,
    twDev: badTw,
    mini: okMini,
    nowMs: startMs + DEFAULT_ALARM_SUSTAIN_MS + 60_000,
  });
  assert.equal(third.alarmTriggered, true);
  assert.equal(third.newlyTriggered.length, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('probeMacMiniCached reuses fresh cache within ttlMs and refreshes after expiry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-mini-cache-'));
  const cachePath = path.join(dir, 'mini-cache.json');
  let probeCalls = 0;
  const probeFn = () => {
    probeCalls += 1;
    return {
      name: 'macmini',
      cores: 10,
      totalMemMb: 16384,
      freeMemMb: 10000,
      load1: 1.5,
      available: true,
      runningSlots: 0,
    };
  };

  const t0 = 1_700_000_000_000;
  const s1 = probeMacMiniCached({ cachePath, ttlMs: 15_000, nowMs: t0, probeFn });
  const s2 = probeMacMiniCached({ cachePath, ttlMs: 15_000, nowMs: t0 + 5_000, probeFn });
  const s3 = probeMacMiniCached({ cachePath, ttlMs: 15_000, nowMs: t0 + 20_000, probeFn });

  assert.equal(s1.available, true);
  assert.equal(s2.load1, 1.5);
  assert.equal(s3.available, true);
  assert.equal(probeCalls, 2);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('probeMacMini allows Tailscale DERP cold connect (ConnectTimeout>=10, timeoutMs>=12000)', () => {
  let capturedArgs = null;
  let capturedOpts = null;
  const sample = probeMacMini({
    execFileSyncImpl: (_cmd, args, opts) => {
      capturedArgs = args;
      capturedOpts = opts;
      return '10\n17179869184\n{ 1.20 1.10 1.00 }\nMach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100000.\nPages inactive: 200000.\nPages speculative: 10000.\nLOCK_SLOTS:0\n';
    },
  });
  assert.equal(sample.available, true);
  const ctIdx = capturedArgs.indexOf('ConnectTimeout=12');
  assert.notEqual(
    ctIdx,
    -1,
    `expected ConnectTimeout=12 in ssh args, got ${JSON.stringify(capturedArgs)}`,
  );
  assert.ok(capturedOpts.timeout >= 12_000, `expected timeout>=12000, got ${capturedOpts.timeout}`);
  assert.ok(
    DEFAULT_MINI_CACHE_TTL_MS >= 60_000,
    `expected DEFAULT_MINI_CACHE_TTL_MS>=60000 so 60s timer keeps cache warm, got ${DEFAULT_MINI_CACHE_TTL_MS}`,
  );
});

test('probeMacMiniCached uses short negativeTtlMs when macmini probe fails so transient SSH timeouts do not poison cache', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-mini-neg-'));
  const cachePath = path.join(dir, 'mini-cache.json');
  let probeCalls = 0;
  const probeFn = () => {
    probeCalls += 1;
    if (probeCalls === 1) {
      return {
        name: 'macmini',
        cores: 0,
        totalMemMb: 0,
        freeMemMb: 0,
        load1: Number.POSITIVE_INFINITY,
        available: false,
        runningSlots: 0,
        error: 'ETIMEDOUT',
      };
    }
    return {
      name: 'macmini',
      cores: 10,
      totalMemMb: 16384,
      freeMemMb: 9000,
      load1: 1.1,
      available: true,
      runningSlots: 0,
    };
  };

  const t0 = 1_700_000_000_000;
  const s1 = probeMacMiniCached({
    cachePath,
    ttlMs: 90_000,
    negativeTtlMs: 5_000,
    nowMs: t0,
    probeFn,
  });
  const s2 = probeMacMiniCached({
    cachePath,
    ttlMs: 90_000,
    negativeTtlMs: 5_000,
    nowMs: t0 + 2_000,
    probeFn,
  });
  const s3 = probeMacMiniCached({
    cachePath,
    ttlMs: 90_000,
    negativeTtlMs: 5_000,
    nowMs: t0 + 6_000,
    probeFn,
  });

  assert.equal(s1.available, false);
  assert.equal(s2.available, false);
  assert.equal(s3.available, true);
  assert.equal(probeCalls, 2);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('findStaleMiniWorktrees flags removed worktrees and >24h copies while keeping active ones', () => {
  const nowMs = 1_700_100_000_000;
  const stale = findStaleMiniWorktrees({
    miniDirs: [
      { name: 'active-lane', mtimeMs: nowMs - 2 * 3600_000 },
      { name: 'old-lane', mtimeMs: nowMs - 26 * 3600_000 },
      { name: 'deleted-lane', mtimeMs: nowMs - 1 * 3600_000 },
      { name: 'cairn', mtimeMs: nowMs - 2 * 3600_000 },
    ],
    activeWorktrees: new Set(['active-lane', 'cairn']),
    nowMs,
  });
  assert.deepEqual(stale, ['old-lane', 'deleted-lane']);
});

test('findRunawayTestRunners flags orphaned or >30m vitest/playwright runners without touching cairn-server', () => {
  const victims = findRunawayTestRunners({
    rows: [
      {
        pid: 101,
        ppid: 1,
        etimes: 120,
        cmd: 'node /home/alice/Code/AgentProjects/cairn/node_modules/.bin/vitest run',
      },
      {
        pid: 102,
        ppid: 50,
        etimes: 2400,
        cmd: 'node /home/alice/Code/AgentProjects/cairn/node_modules/.bin/vitest run',
      },
      {
        pid: 103,
        ppid: 50,
        etimes: 120,
        cmd: 'node /home/alice/Code/AgentProjects/cairn/node_modules/.bin/vitest run',
      },
      { pid: 104, ppid: 1, etimes: 99999, cmd: 'node /home/alice/cairn-server/dist/index.js' },
      {
        pid: 105,
        ppid: 1,
        etimes: 99999,
        cmd: 'node /home/alice/deploy-build/scripts/ops/deploy/placement.mjs --check-alarm',
      },
    ],
    maxAgeSec: 1800,
  });
  assert.deepEqual(
    victims.map((v) => v.pid),
    [101, 102],
  );
});

test('pickPlacementTarget routes vitest/build to 16GB macmini (~5GB free, idle) when 32GB tw-dev is under CPU load', () => {
  for (const jobKind of ['vitest', 'build', 'typecheck']) {
    const decision = pickPlacementTarget({
      jobKind,
      canSpillToMini: true,
      machines: [
        {
          name: 'tw-dev',
          cores: 8,
          totalMemMb: 32768,
          freeMemMb: 19500,
          load1: 6.4,
          prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
          runningSlots: 1,
        },
        {
          name: 'macmini',
          cores: 10,
          totalMemMb: 16384,
          freeMemMb: 5000,
          load1: 1.8,
          prodReserveMb: 0,
          runningSlots: 0,
        },
      ],
    });
    assert.equal(
      decision.target,
      'macmini',
      `expected ${jobKind} to route to idle macmini (5000MB free) over loaded tw-dev, got ${decision.target} (${JSON.stringify(decision.scores)})`,
    );
  }
});

test('pickPlacementTarget prefers idle dedicated macmini over idle prod-hosting tw-dev (including single-spec e2e)', () => {
  for (const jobKind of ['vitest', 'build', 'typecheck', 'e2e']) {
    const decision = pickPlacementTarget({
      jobKind,
      canSpillToMini: true,
      machines: [
        {
          name: 'tw-dev',
          cores: 8,
          totalMemMb: 32768,
          freeMemMb: 13000,
          load1: 0.6,
          prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
          runningSlots: 0,
        },
        {
          name: 'macmini',
          cores: 10,
          totalMemMb: 16384,
          freeMemMb: 5900,
          load1: 1.8,
          prodReserveMb: 0,
          runningSlots: 0,
        },
      ],
    });
    assert.equal(
      decision.target,
      'macmini',
      `expected idle dedicated macmini to take ${jobKind} over idle prod-hosting tw-dev, got ${decision.target} (${JSON.stringify(decision.scores)})`,
    );
  }
});

test('pickPlacementTarget balances back to tw-dev when macmini is busy and spreads 6 lanes >=33% to macmini', async () => {
  const busyMiniDecision = pickPlacementTarget({
    jobKind: 'vitest',
    canSpillToMini: true,
    machines: [
      {
        name: 'tw-dev',
        cores: 8,
        totalMemMb: 32768,
        freeMemMb: 13000,
        load1: 0.6,
        prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
        runningSlots: 0,
      },
      {
        name: 'macmini',
        cores: 10,
        totalMemMb: 16384,
        freeMemMb: 5900,
        load1: 6.5,
        prodReserveMb: 0,
        runningSlots: 2,
      },
    ],
  });
  assert.equal(busyMiniDecision.target, 'tw-dev');

  const drill = await runStressDrill({
    lanes: 6,
    jobKind: 'vitest',
    machines: [
      {
        name: 'tw-dev',
        cores: 8,
        totalMemMb: 32768,
        freeMemMb: 14000,
        load1: 0.6,
        prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
        runningSlots: 0,
        available: true,
      },
      {
        name: 'macmini',
        cores: 10,
        totalMemMb: 16384,
        freeMemMb: 7500,
        load1: 1.8,
        prodReserveMb: 0,
        runningSlots: 0,
        available: true,
      },
    ],
    checkProdHealth: async () => 200,
  });
  assert.equal(drill.passed, true);
  assert.ok(
    drill.counts.macmini >= 2,
    `expected macmini to take >=2 of 6 lanes (>=33%), got ${JSON.stringify(drill.counts)}`,
  );
  assert.ok(
    drill.counts['tw-dev'] >= 2,
    `expected tw-dev to take >=2 of 6 lanes, got ${JSON.stringify(drill.counts)}`,
  );
});

test('summarizePlacementMetrics tracks spillable offload share separately from non-spillable local slots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-spill-'));
  const metricsPath = path.join(dir, 'metrics.jsonl');
  const baseTs = 1_700_000_000_000;

  recordPlacementMetric(metricsPath, {
    ts: baseTs + 1000,
    target: 'macmini',
    jobKind: 'vitest',
    canSpill: true,
  });
  recordPlacementMetric(metricsPath, {
    ts: baseTs + 2000,
    target: 'tw-dev',
    jobKind: 'vitest',
    canSpill: true,
  });
  recordPlacementMetric(metricsPath, {
    ts: baseTs + 3000,
    target: 'tw-dev',
    jobKind: 'generic',
    canSpill: false,
  });

  const summary = summarizePlacementMetrics(metricsPath, baseTs);
  assert.equal(summary.spillableCounts.macmini, 1);
  assert.equal(summary.spillableCounts['tw-dev'], 1);
  assert.equal(summary.spillableCounts.miniSharePct, 50);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('countActiveMiniLockSlots counts only actively flocked mini-heavy-*.lock files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-mini-locks-'));
  fs.writeFileSync(path.join(dir, 'mini-heavy-1.lock'), '');
  fs.writeFileSync(path.join(dir, 'mini-heavy-2.lock'), '');
  assert.equal(countActiveMiniLockSlots(dir), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('countActiveLockSlots ignores .guard.lock dirs, dead PIDs, and stale corrupt files while counting live slot locks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-tw-locks-'));
  try {
    fs.mkdirSync(path.join(dir, 'slot-1.lock.guard.lock'));
    fs.mkdirSync(path.join(dir, 'budget.lock.guard.lock'));
    fs.writeFileSync(path.join(dir, 'other.lock'), JSON.stringify({ pid: process.pid }));
    fs.writeFileSync(path.join(dir, 'slot-1.lock'), JSON.stringify({ pid: 999_991, weight: 2 }));
    fs.writeFileSync(
      path.join(dir, 'slot-2.lock'),
      JSON.stringify({ pid: process.pid, weight: 2 }),
    );
    fs.writeFileSync(path.join(dir, 'slot-3.lock'), `${process.pid}\n`);
    const staleEmpty = path.join(dir, 'slot-4.lock');
    fs.writeFileSync(staleEmpty, '');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(staleEmpty, oldTime, oldTime);

    const alive = new Set([process.pid]);
    const count = countActiveLockSlots(dir, fs, (pid) => alive.has(pid));
    assert.equal(count, 2);

    fs.writeFileSync(path.join(dir, 'slot-5.lock'), '');
    assert.equal(
      countActiveLockSlots(dir, fs, (pid) => alive.has(pid)),
      3,
    );
    assert.equal(countActiveLockSlots(path.join(dir, 'missing')), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
