import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeMachineBudget,
  DEFAULT_ALARM_SUSTAIN_MS,
  DEFAULT_TW_DEV_PROD_RESERVE_MB,
  evaluateAlarmState,
  isMachineHealthy,
  parseMacProbeOutput,
  parseProcMeminfo,
  pickPlacementTarget,
  recordPlacementMetric,
  runStressDrill,
  summarizePlacementMetrics,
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
