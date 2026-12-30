#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_TW_DEV_PROD_RESERVE_MB = 4096;
export const DEFAULT_ALARM_SUSTAIN_MS = 5 * 60_000;
export const MIN_HEALTHY_FREE_PCT = 15;
export const MAX_HEALTHY_LOAD_PER_CORE = 1.5;
export const PROD_HOST_SCORE_PENALTY = 0.25;

export const JOB_PROFILES = Object.freeze({
  e2e: Object.freeze({ jobMemMb: 2048, coresPerJob: 2 }),
  vite: Object.freeze({ jobMemMb: 2048, coresPerJob: 2 }),
  chrome: Object.freeze({ jobMemMb: 3072, coresPerJob: 2 }),
  eval: Object.freeze({ jobMemMb: 2048, coresPerJob: 2 }),
  build: Object.freeze({ jobMemMb: 2048, coresPerJob: 2 }),
  vitest: Object.freeze({ jobMemMb: 1536, coresPerJob: 2 }),
  typecheck: Object.freeze({ jobMemMb: 2048, coresPerJob: 2 }),
  biome: Object.freeze({ jobMemMb: 1024, coresPerJob: 1 }),
  generic: Object.freeze({ jobMemMb: 1536, coresPerJob: 2 }),
});

export function getJobProfile(jobKind = 'generic') {
  return JOB_PROFILES[jobKind] ?? JOB_PROFILES.generic;
}

export function computeMachineBudget({
  cores,
  totalMemMb,
  prodReserveMb = 0,
  jobMemMb = 2048,
  coresPerJob = 2,
}) {
  const safeCores = Number.isFinite(cores) && cores > 0 ? cores : 0;
  const safeTotalMemMb = Number.isFinite(totalMemMb) && totalMemMb > 0 ? totalMemMb : 0;
  const safeProdReserveMb = Number.isFinite(prodReserveMb) && prodReserveMb > 0 ? prodReserveMb : 0;
  const safeJobMemMb = Number.isFinite(jobMemMb) && jobMemMb > 0 ? jobMemMb : 2048;
  const safeCoresPerJob = Number.isFinite(coresPerJob) && coresPerJob > 0 ? coresPerJob : 2;

  const usableMemMb = Math.max(0, safeTotalMemMb - safeProdReserveMb);
  const memSlots = Math.floor(usableMemMb / safeJobMemMb);
  const coreSlots = safeCores > 0 ? Math.max(1, Math.floor(safeCores / safeCoresPerJob)) : 0;
  const maxSlots = Math.max(0, Math.min(coreSlots, memSlots));
  const minFreeMb = Math.max(Math.ceil(safeTotalMemMb * 0.15), safeProdReserveMb);

  return {
    maxSlots,
    coreSlots,
    memSlots,
    usableMemMb,
    minFreeMb,
    prodReserveMb: safeProdReserveMb,
  };
}

export function isMachineHealthy({ freeMemMb, totalMemMb, load1, cores }) {
  const freePct =
    Number.isFinite(totalMemMb) && totalMemMb > 0 && Number.isFinite(freeMemMb)
      ? (freeMemMb / totalMemMb) * 100
      : 0;
  const loadPerCore =
    Number.isFinite(cores) && cores > 0 && Number.isFinite(load1)
      ? load1 / cores
      : Number.POSITIVE_INFINITY;

  const reasons = [];
  if (freePct < MIN_HEALTHY_FREE_PCT) {
    reasons.push(`low_free_mem:${freePct.toFixed(1)}%`);
  }
  if (loadPerCore > MAX_HEALTHY_LOAD_PER_CORE) {
    reasons.push(`high_load_per_core:${loadPerCore.toFixed(2)}`);
  }

  return {
    healthy: reasons.length === 0,
    freePct,
    loadPerCore,
    reasons,
  };
}

function normalizeMachineEntries(machines) {
  if (Array.isArray(machines)) {
    return machines.map((m) => ({
      ...m,
      name: m.name ?? m.id,
    }));
  }
  if (machines && typeof machines === 'object') {
    return Object.entries(machines).map(([name, m]) => ({
      ...m,
      name: m?.name ?? name,
    }));
  }
  return [];
}

export function pickPlacementTarget({ machines, jobKind = 'generic', canSpillToMini = true }) {
  const profile = getJobProfile(jobKind);
  const entries = normalizeMachineEntries(machines);
  const scores = {};
  const candidates = [];

  for (const machine of entries) {
    const name = machine.name;
    if (!name) {
      continue;
    }

    if (name === 'macmini' && !canSpillToMini) {
      scores[name] = { eligible: false, score: null, reason: 'spill_disabled' };
      continue;
    }

    if (machine.available === false) {
      scores[name] = { eligible: false, score: null, reason: 'unavailable' };
      continue;
    }

    if (machine.admit === false) {
      scores[name] = { eligible: false, score: null, reason: 'alarm_admission_paused' };
      continue;
    }

    const defaultReserve = name === 'tw-dev' ? DEFAULT_TW_DEV_PROD_RESERVE_MB : 0;
    const prodReserveMb = machine.prodReserveMb ?? defaultReserve;
    const runningSlots = machine.runningSlots ?? 0;
    const jobMemMb = machine.jobMemMb ?? profile.jobMemMb;
    const coresPerJob = machine.coresPerJob ?? profile.coresPerJob;

    const budget = computeMachineBudget({
      cores: machine.cores,
      totalMemMb: machine.totalMemMb,
      prodReserveMb,
      jobMemMb,
      coresPerJob,
    });

    const health = isMachineHealthy({
      freeMemMb: machine.freeMemMb,
      totalMemMb: machine.totalMemMb,
      load1: machine.load1,
      cores: machine.cores,
    });

    const slotRatio = budget.maxSlots > 0 ? runningSlots / budget.maxSlots : 1;
    const usableFreeRatio =
      budget.usableMemMb > 0
        ? Math.max(0, Math.min(1, (machine.freeMemMb - prodReserveMb) / budget.usableMemMb))
        : 0;
    const prodHostPenalty = prodReserveMb > 0 ? PROD_HOST_SCORE_PENALTY : 0;
    const score = Number(
      (
        usableFreeRatio * 0.25 -
        health.loadPerCore * 0.7 -
        slotRatio * 0.5 -
        prodHostPenalty
      ).toFixed(6),
    );

    const rejectionReasons = [];
    if (!health.healthy) {
      rejectionReasons.push(...health.reasons);
    }
    if (budget.maxSlots <= 0 || runningSlots >= budget.maxSlots) {
      rejectionReasons.push(`slots_full:${runningSlots}/${budget.maxSlots}`);
    }
    if (machine.freeMemMb < budget.minFreeMb || machine.freeMemMb - jobMemMb < budget.minFreeMb) {
      rejectionReasons.push(
        `below_free_budget:${Math.round(machine.freeMemMb)}MB<${budget.minFreeMb + jobMemMb}MB`,
      );
    }

    const eligible = rejectionReasons.length === 0;
    scores[name] = {
      eligible,
      score,
      freePct: Number(health.freePct.toFixed(2)),
      loadPerCore: Number(health.loadPerCore.toFixed(3)),
      runningSlots,
      maxSlots: budget.maxSlots,
      minFreeMb: budget.minFreeMb,
      reason: eligible ? 'ok' : rejectionReasons.join(','),
    };

    if (eligible) {
      candidates.push({ name, score });
    }
  }

  if (candidates.length === 0) {
    const reasons = Object.entries(scores)
      .map(([name, info]) => `${name}=${info.reason}`)
      .join('; ');
    return {
      target: 'wait',
      reason: reasons ? `all_machines_over_budget(${reasons})` : 'no_machines_configured',
      scores,
    };
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (a.name === 'macmini') {
      return -1;
    }
    if (b.name === 'macmini') {
      return 1;
    }
    return a.name.localeCompare(b.name);
  });

  const winner = candidates[0];
  return {
    target: winner.name,
    reason: `highest_headroom_score:${winner.score}`,
    scores,
  };
}

export function evaluateAlarmState({
  prevState = {},
  machine,
  sample,
  nowMs = Date.now(),
  sustainMs = DEFAULT_ALARM_SUSTAIN_MS,
}) {
  const health = isMachineHealthy(sample);
  const breached = !health.healthy;
  const previous = prevState?.[machine] ?? {
    breachSinceMs: null,
    breachDurationMs: 0,
    alarm: false,
    admit: true,
    reasons: [],
  };

  let nextMachineState;
  if (!breached) {
    nextMachineState = {
      breachSinceMs: null,
      breachDurationMs: 0,
      alarm: false,
      admit: true,
      reasons: [],
      freePct: Number(health.freePct.toFixed(2)),
      loadPerCore: Number(health.loadPerCore.toFixed(3)),
      lastSampleMs: nowMs,
    };
  } else {
    const breachSinceMs = previous.breachSinceMs ?? nowMs;
    const breachDurationMs = Math.max(0, nowMs - breachSinceMs);
    const alarm = breachDurationMs >= sustainMs;
    nextMachineState = {
      breachSinceMs,
      breachDurationMs,
      alarm,
      admit: !alarm,
      reasons: health.reasons,
      freePct: Number(health.freePct.toFixed(2)),
      loadPerCore: Number(health.loadPerCore.toFixed(3)),
      lastSampleMs: nowMs,
    };
  }

  return {
    machine,
    breached,
    admit: nextMachineState.admit,
    alarm: nextMachineState.alarm,
    breachSinceMs: nextMachineState.breachSinceMs,
    breachDurationMs: nextMachineState.breachDurationMs,
    reasons: nextMachineState.reasons,
    state: {
      ...(prevState ?? {}),
      [machine]: nextMachineState,
    },
  };
}

export function recordPlacementMetric(metricsPath, event) {
  const entry = {
    ts: event.ts ?? Date.now(),
    target: event.target ?? 'wait',
    jobKind: event.jobKind ?? 'generic',
    canSpill: typeof event.canSpill === 'boolean' ? event.canSpill : null,
    waitMs: Number.isFinite(event.waitMs) ? event.waitMs : 0,
    twDevLoad: Number.isFinite(event.twDevLoad) ? event.twDevLoad : null,
    twDevFreeMb: Number.isFinite(event.twDevFreeMb) ? event.twDevFreeMb : null,
    miniLoad: Number.isFinite(event.miniLoad) ? event.miniLoad : null,
    miniFreeMb: Number.isFinite(event.miniFreeMb) ? event.miniFreeMb : null,
    alarmTriggered: Boolean(event.alarmTriggered),
  };

  fs.mkdirSync(path.dirname(metricsPath), { recursive: true });
  fs.appendFileSync(metricsPath, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

export function summarizePlacementMetrics(metricsPath, sinceMs = 0) {
  const dispatchedCounts = {
    'tw-dev': 0,
    macmini: 0,
    wait: 0,
  };
  const spillableCounts = {
    'tw-dev': 0,
    macmini: 0,
    wait: 0,
    miniSharePct: null,
  };
  const machines = {
    'tw-dev': { peakLoad: null, minFreeMb: null, samples: 0 },
    macmini: { peakLoad: null, minFreeMb: null, samples: 0 },
  };

  let totalEvents = 0;
  let alarmCount = 0;
  let longestQueueWaitMs = 0;

  if (!fs.existsSync(metricsPath)) {
    return {
      windowSinceMs: sinceMs,
      totalEvents,
      alarmCount,
      longestQueueWaitMs,
      dispatchedCounts,
      spillableCounts,
      machines,
    };
  }

  const raw = fs.readFileSync(metricsPath, 'utf8');
  const lines = raw.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let item;
    try {
      item = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Number.isFinite(item.ts) || item.ts < sinceMs) {
      continue;
    }

    totalEvents += 1;
    if (item.alarmTriggered) {
      alarmCount += 1;
    }
    if (Number.isFinite(item.waitMs) && item.waitMs > longestQueueWaitMs) {
      longestQueueWaitMs = item.waitMs;
    }

    const target = item.target ?? 'wait';
    dispatchedCounts[target] = (dispatchedCounts[target] ?? 0) + 1;
    if (item.canSpill === true) {
      spillableCounts[target] = (spillableCounts[target] ?? 0) + 1;
    }

    if (Number.isFinite(item.twDevLoad)) {
      machines['tw-dev'].peakLoad =
        machines['tw-dev'].peakLoad === null
          ? item.twDevLoad
          : Math.max(machines['tw-dev'].peakLoad, item.twDevLoad);
      machines['tw-dev'].samples += 1;
    }
    if (Number.isFinite(item.twDevFreeMb)) {
      machines['tw-dev'].minFreeMb =
        machines['tw-dev'].minFreeMb === null
          ? item.twDevFreeMb
          : Math.min(machines['tw-dev'].minFreeMb, item.twDevFreeMb);
    }
    if (Number.isFinite(item.miniLoad)) {
      machines.macmini.peakLoad =
        machines.macmini.peakLoad === null
          ? item.miniLoad
          : Math.max(machines.macmini.peakLoad, item.miniLoad);
      machines.macmini.samples += 1;
    }
    if (Number.isFinite(item.miniFreeMb)) {
      machines.macmini.minFreeMb =
        machines.macmini.minFreeMb === null
          ? item.miniFreeMb
          : Math.min(machines.macmini.minFreeMb, item.miniFreeMb);
    }
  }

  const spillableDispatched = spillableCounts['tw-dev'] + spillableCounts.macmini;
  if (spillableDispatched > 0) {
    spillableCounts.miniSharePct = Number(
      ((spillableCounts.macmini / spillableDispatched) * 100).toFixed(1),
    );
  }

  return {
    windowSinceMs: sinceMs,
    totalEvents,
    alarmCount,
    longestQueueWaitMs,
    dispatchedCounts,
    spillableCounts,
    machines,
  };
}

export const DEFAULT_PLACEMENT_METRICS_PATH = path.join(
  os.tmpdir(),
  'cairn-placement-metrics.jsonl',
);
export const DEFAULT_ALARM_STATE_PATH = path.join(os.tmpdir(), 'cairn-placement-alarm.json');
export const DEFAULT_ALARM_EVENTS_PATH = path.join(
  os.tmpdir(),
  'cairn-placement-alarm-events.jsonl',
);
export const DEFAULT_MINI_CACHE_PATH = path.join(os.tmpdir(), 'cairn-placement-mini-cache.json');
export const DEFAULT_MINI_CACHE_TTL_MS = 90_000;
export const DEFAULT_MINI_NEGATIVE_CACHE_TTL_MS = 5_000;

export function formatPlacementSection(summary) {
  if (!summary || summary.totalEvents === 0) {
    return ['12 heavy-job placement (24h): no heavy jobs recorded yet'];
  }
  const fmtMachine = (name) => {
    const m = summary.machines?.[name] ?? {};
    const peak = m.peakLoad === null || m.peakLoad === undefined ? 'n/a' : m.peakLoad.toFixed(2);
    const minFree =
      m.minFreeMb === null || m.minFreeMb === undefined ? 'n/a' : `${Math.round(m.minFreeMb)}MB`;
    return `${name} peakLoad=${peak} minFree=${minFree} dispatched=${summary.dispatchedCounts?.[name] ?? 0}`;
  };
  const waitSec = ((summary.longestQueueWaitMs ?? 0) / 1000).toFixed(1);
  return [
    `12 heavy-job placement (24h): ${summary.totalEvents} jobs, longestWait=${waitSec}s, alarms=${summary.alarmCount ?? 0}`,
    `   ${fmtMachine('tw-dev')}`,
    `   ${fmtMachine('macmini')}`,
  ];
}

export function parseProcMeminfo(meminfoText) {
  const fields = {};
  for (const line of meminfoText.split('\n')) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line.trim());
    if (match) {
      fields[match[1]] = Number(match[2]);
    }
  }

  const totalKb = fields.MemTotal ?? 0;
  const availKb =
    fields.MemAvailable ?? (fields.MemFree ?? 0) + (fields.Buffers ?? 0) + (fields.Cached ?? 0);

  return {
    totalMemMb: Math.round(totalKb / 1024),
    freeMemMb: Math.round(availKb / 1024),
  };
}

export function parseMacProbeOutput(output) {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 3) {
    throw new Error('incomplete_macmini_probe_output');
  }

  const cores = Number(lines[0]);
  const totalBytes = Number(lines[1]);
  const loadMatch = /([0-9]+(?:\.[0-9]+)?)/.exec(lines[2]);
  const load1 = loadMatch ? Number(loadMatch[1]) : Number.NaN;

  let pageSize = 16384;
  const pageStats = {};
  for (const line of lines.slice(3)) {
    const sizeMatch = /page size of (\d+) bytes/i.exec(line);
    if (sizeMatch) {
      pageSize = Number(sizeMatch[1]);
      continue;
    }
    const statMatch = /^([^:]+):\s+(\d+)\./.exec(line);
    if (statMatch) {
      pageStats[statMatch[1].trim().toLowerCase()] = Number(statMatch[2]);
    }
  }

  const freePages =
    (pageStats['pages free'] ?? 0) +
    (pageStats['pages inactive'] ?? 0) +
    (pageStats['pages speculative'] ?? 0) +
    (pageStats['pages purgeable'] ?? 0);

  const totalMemMb = Math.round(totalBytes / (1024 * 1024));
  const freeMemMb = Math.round((freePages * pageSize) / (1024 * 1024));

  return {
    name: 'macmini',
    cores,
    totalMemMb,
    freeMemMb,
    load1,
    prodReserveMb: 0,
    available: Number.isFinite(cores) && cores > 0 && totalMemMb > 0 && Number.isFinite(load1),
  };
}

export const DEFAULT_MINI_LOCAL_LOCK_DIR = path.join(
  process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'),
  'cairn-integration',
);

export function countActiveMiniLockSlots(
  lockDir = process.env.PLACEMENT_MINI_LOCAL_LOCK_DIR ?? DEFAULT_MINI_LOCAL_LOCK_DIR,
  { fsImpl = fs, execFileSyncImpl = execFileSync } = {},
) {
  if (!lockDir || !fsImpl.existsSync(lockDir)) {
    return 0;
  }
  let lockPaths;
  try {
    lockPaths = fsImpl
      .readdirSync(lockDir)
      .filter((name) => /^mini-heavy-\d+\.lock$/.test(name))
      .map((name) => path.join(lockDir, name));
  } catch {
    return 0;
  }
  if (lockPaths.length === 0) {
    return 0;
  }
  try {
    const out = execFileSyncImpl(
      'sh',
      [
        '-c',
        'command -v flock >/dev/null 2>&1 || { printf 0; exit 0; }; c=0; for f in "$@"; do flock -n "$f" true 2>/dev/null || c=$((c+1)); done; printf %d "$c"',
        '_',
        ...lockPaths,
      ],
      { encoding: 'utf8', timeout: 2_000 },
    );
    const parsed = Number(out.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

const SLOT_LOCK_FILE_RE = /^slot-\d+\.lock$/;
const PARTIAL_LOCK_WRITE_GRACE_MS = 5_000;

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function parseSlotLockPid(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const pid = Number.parseInt(trimmed, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    const pid = Number(parsed?.pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function countActiveLockSlots(
  lockDir,
  fsImpl = fs,
  isPidAlive = defaultIsPidAlive,
  nowMs = Date.now(),
) {
  if (!lockDir || !fsImpl.existsSync(lockDir)) {
    return 0;
  }
  const entries = fsImpl.readdirSync(lockDir);
  let active = 0;
  for (const name of entries) {
    if (!SLOT_LOCK_FILE_RE.test(name)) continue;
    if (typeof fsImpl.readFileSync !== 'function') {
      active += 1;
      continue;
    }
    const fullPath = path.join(lockDir, name);
    let raw;
    try {
      raw = fsImpl.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    const pid = parseSlotLockPid(raw);
    if (pid !== null) {
      if (isPidAlive(pid)) active += 1;
      continue;
    }
    if (typeof fsImpl.statSync === 'function') {
      try {
        const stat = fsImpl.statSync(fullPath);
        if (nowMs - stat.mtimeMs < PARTIAL_LOCK_WRITE_GRACE_MS) {
          active += 1;
        }
      } catch {}
    }
  }
  return active;
}

export function probeLocalTwDev({
  fsImpl = fs,
  osImpl = os,
  lockDir = process.env.PLACEMENT_TW_DEV_LOCK_DIR ??
    process.env.CAIRN_HEAVY_SLOTS_DIR ??
    '/tmp/cairn-heavy-slots',
  prodReserveMb = DEFAULT_TW_DEV_PROD_RESERVE_MB,
} = {}) {
  const cores = osImpl.cpus().length;
  const load1 = osImpl.loadavg()[0];
  let totalMemMb = Math.round(osImpl.totalmem() / (1024 * 1024));
  let freeMemMb = Math.round(osImpl.freemem() / (1024 * 1024));

  if (fsImpl.existsSync('/proc/meminfo')) {
    const parsed = parseProcMeminfo(fsImpl.readFileSync('/proc/meminfo', 'utf8'));
    if (parsed.totalMemMb > 0) {
      totalMemMb = parsed.totalMemMb;
      freeMemMb = parsed.freeMemMb;
    }
  }

  return {
    name: 'tw-dev',
    cores,
    totalMemMb,
    freeMemMb,
    load1,
    prodReserveMb,
    runningSlots: countActiveLockSlots(lockDir, fsImpl),
    available: true,
  };
}

export const DEFAULT_MINI_WORKTREE_MAX_AGE_MS = 24 * 3600_000;
export const DEFAULT_MINI_REAP_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_RUNAWAY_MAX_AGE_SEC = 1800;

export function findStaleMiniWorktrees({
  miniDirs = [],
  activeWorktrees = new Set(),
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MINI_WORKTREE_MAX_AGE_MS,
} = {}) {
  const stale = [];
  for (const entry of miniDirs) {
    if (!entry?.name || entry.name === 'cairn') continue;
    const isGone = !activeWorktrees.has(entry.name);
    const isExpired =
      typeof entry.mtimeMs === 'number' &&
      Number.isFinite(entry.mtimeMs) &&
      nowMs - entry.mtimeMs > maxAgeMs;
    if (isGone || isExpired) {
      stale.push(entry.name);
    }
  }
  return stale;
}

export function reapStaleMiniWorktrees({
  execFileSyncImpl = execFileSync,
  fsImpl = fs,
  host = process.env.PLACEMENT_MINI_HOST ?? 'macmini',
  worktreesRoot = process.env.PLACEMENT_WORKTREES_ROOT ??
    path.join(os.homedir(), 'Code', 'AgentProjects', 'cairn', '.claude', 'worktrees'),
  stampPath = process.env.PLACEMENT_MINI_REAP_STAMP_PATH ?? '/tmp/cairn-mini-reap.stamp',
  nowMs = Date.now(),
  intervalMs = DEFAULT_MINI_REAP_INTERVAL_MS,
  maxAgeMs = DEFAULT_MINI_WORKTREE_MAX_AGE_MS,
} = {}) {
  if (!host || !String(host).trim()) return { skipped: true, removed: [] };
  try {
    if (fsImpl.existsSync(stampPath)) {
      const prev = Number(fsImpl.readFileSync(stampPath, 'utf8').trim());
      if (Number.isFinite(prev) && nowMs - prev >= 0 && nowMs - prev < intervalMs) {
        return { skipped: true, removed: [] };
      }
    }
  } catch {}
  try {
    fsImpl.writeFileSync(stampPath, `${nowMs}\n`, 'utf8');
  } catch {}

  const activeWorktrees = new Set(['cairn']);
  try {
    if (fsImpl.existsSync(worktreesRoot)) {
      for (const name of fsImpl.readdirSync(worktreesRoot)) {
        activeWorktrees.add(name);
      }
    }
  } catch {}

  try {
    const listCmd =
      'for d in ~/cairn-heavy/*; do [ -d "$d" ] || continue; mt=$(stat -f %m "$d" 2>/dev/null || echo 0); echo "$(basename "$d") $mt"; done';
    const stdout = execFileSyncImpl(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', host, listCmd],
      { encoding: 'utf8', timeout: 15_000 },
    );
    const miniDirs = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, secStr] = line.split(/\s+/);
        const sec = Number(secStr);
        return { name, mtimeMs: Number.isFinite(sec) && sec > 0 ? sec * 1000 : nowMs };
      });
    const stale = findStaleMiniWorktrees({ miniDirs, activeWorktrees, nowMs, maxAgeMs });
    if (stale.length > 0) {
      const quoted = stale.map((n) => `"${n.replace(/[^A-Za-z0-9._-]/g, '')}"`).join(' ');
      execFileSyncImpl(
        'ssh',
        [
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=12',
          host,
          `cd ~/cairn-heavy && rm -rf -- ${quoted}`,
        ],
        { encoding: 'utf8', timeout: 15_000 },
      );
    }
    return { skipped: false, removed: stale };
  } catch (error) {
    return {
      skipped: false,
      removed: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function findRunawayTestRunners({
  rows = [],
  maxAgeSec = DEFAULT_RUNAWAY_MAX_AGE_SEC,
} = {}) {
  const victims = [];
  for (const row of rows) {
    if (!row || !Number.isInteger(row.pid) || row.pid <= 1) continue;
    const cmd = String(row.cmd ?? '');
    if (
      cmd.includes('cairn-server') ||
      cmd.includes('deploy-build') ||
      cmd.includes('placement.mjs') ||
      cmd.includes('heavy-slots.mjs') ||
      cmd.includes('cairn-eval')
    ) {
      continue;
    }
    const isTestRunner = /\b(vitest|playwright)\b/.test(cmd);
    if (!isTestRunner) continue;
    const isOrphan = row.ppid === 1 && row.etimes >= 60;
    const isRunaway = row.etimes >= maxAgeSec;
    if (isOrphan || isRunaway) {
      victims.push(row);
    }
  }
  return victims;
}

export function reapRunawayTestRunners({
  execFileSyncImpl = execFileSync,
  killImpl = (pid, sig) => process.kill(pid, sig),
  maxAgeSec = DEFAULT_RUNAWAY_MAX_AGE_SEC,
} = {}) {
  try {
    const stdout = execFileSyncImpl('ps', ['-eo', 'pid=,ppid=,etimes=,args='], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    const rows = stdout
      .split(/\r?\n/)
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line))
      .filter(Boolean)
      .map((m) => ({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        etimes: Number(m[3]),
        cmd: m[4],
      }));
    const victims = findRunawayTestRunners({ rows, maxAgeSec });
    const killed = [];
    for (const v of victims) {
      try {
        killImpl(v.pid, 'SIGTERM');
        killed.push(v.pid);
      } catch {}
    }
    return { killed };
  } catch {
    return { killed: [] };
  }
}

export function probeMacMini({
  execFileSyncImpl = execFileSync,
  host = process.env.PLACEMENT_MINI_HOST ?? 'macmini',
  timeoutMs = 15_000,
  lockDir = process.env.PLACEMENT_MINI_LOCK_DIR ?? '/tmp/cairn-placement-locks',
} = {}) {
  if (!host || !String(host).trim()) {
    return {
      name: 'macmini',
      cores: 0,
      totalMemMb: 0,
      freeMemMb: 0,
      load1: Number.POSITIVE_INFINITY,
      prodReserveMb: 0,
      runningSlots: 0,
      available: false,
      error: 'disabled',
    };
  }
  try {
    const remoteCmd = `sysctl -n hw.ncpu hw.memsize vm.loadavg && vm_stat && echo LOCK_SLOTS:$(find "${lockDir}" -maxdepth 1 -name '*.lock' 2>/dev/null | wc -l | tr -d ' ')`;
    const stdout = execFileSyncImpl(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', host, remoteCmd],
      { encoding: 'utf8', timeout: timeoutMs },
    );
    const lockMatch = /LOCK_SLOTS:(\d+)/.exec(stdout);
    const runningSlots = lockMatch ? Number(lockMatch[1]) : 0;
    const cleaned = stdout.replace(/LOCK_SLOTS:\d+/g, '').trim();
    return {
      ...parseMacProbeOutput(cleaned),
      runningSlots,
    };
  } catch (error) {
    return {
      name: 'macmini',
      cores: 0,
      totalMemMb: 0,
      freeMemMb: 0,
      load1: Number.POSITIVE_INFINITY,
      prodReserveMb: 0,
      runningSlots: 0,
      available: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function probeMacMiniCached({
  cachePath = process.env.PLACEMENT_MINI_CACHE_PATH ?? DEFAULT_MINI_CACHE_PATH,
  ttlMs = DEFAULT_MINI_CACHE_TTL_MS,
  negativeTtlMs = DEFAULT_MINI_NEGATIVE_CACHE_TTL_MS,
  nowMs = Date.now(),
  forceRefresh = false,
  probeFn = probeMacMini,
  miniLockDir,
  ...probeOpts
} = {}) {
  const overlayLocalSlots = (sample) => {
    if (!sample?.available) return sample;
    if (miniLockDir === undefined && probeFn !== probeMacMini) return sample;
    const localSlots = countActiveMiniLockSlots(miniLockDir);
    return {
      ...sample,
      runningSlots: Math.max(sample.runningSlots ?? 0, localSlots),
    };
  };
  if (!forceRefresh && ttlMs > 0) {
    const cached = readJsonIfExists(cachePath, null);
    const effectiveTtlMs =
      cached?.sample?.available === false ? Math.min(ttlMs, negativeTtlMs) : ttlMs;
    if (
      cached &&
      typeof cached.ts === 'number' &&
      nowMs - cached.ts >= 0 &&
      nowMs - cached.ts <= effectiveTtlMs &&
      cached.sample &&
      typeof cached.sample === 'object'
    ) {
      return overlayLocalSlots(cached.sample);
    }
  }
  const sample = probeFn(probeOpts);
  try {
    writeJsonAtomic(cachePath, { ts: nowMs, sample });
  } catch {}
  return overlayLocalSlots(sample);
}

export function syncAlarmState({
  alarmStatePath = process.env.PLACEMENT_ALARM_STATE_PATH ?? DEFAULT_ALARM_STATE_PATH,
  twDev,
  mini = null,
  nowMs = Date.now(),
  sustainMs = DEFAULT_ALARM_SUSTAIN_MS,
} = {}) {
  const prevState = readJsonIfExists(alarmStatePath, {});
  let state = prevState;

  const twEval = twDev
    ? evaluateAlarmState({
        prevState: state,
        machine: 'tw-dev',
        sample: twDev,
        nowMs,
        sustainMs,
      })
    : null;
  if (twEval) {
    state = twEval.state;
  }

  const miniEval = mini?.available
    ? evaluateAlarmState({
        prevState: state,
        machine: 'macmini',
        sample: mini,
        nowMs,
        sustainMs,
      })
    : null;
  if (miniEval) {
    state = miniEval.state;
  }

  try {
    writeJsonAtomic(alarmStatePath, state);
  } catch {}

  const alerts = [twEval, miniEval]
    .filter((entry) => entry?.alarm)
    .map((entry) => ({
      machine: entry.machine,
      admit: entry.admit,
      breachDurationMs: entry.breachDurationMs,
      reasons: entry.reasons,
    }));

  const newlyTriggered = alerts.filter((alert) => !prevState?.[alert.machine]?.alarm);

  return {
    state,
    alerts,
    newlyTriggered,
    alarmTriggered: alerts.length > 0,
    twEval,
    miniEval,
  };
}

export function notifyPlacementAlarms({
  newlyTriggered = [],
  nowMs = Date.now(),
  eventsPath = process.env.PLACEMENT_ALARM_EVENTS_PATH ?? DEFAULT_ALARM_EVENTS_PATH,
  webhookUrl = process.env.CAIRN_ALERT_WEBHOOK_URL ?? '',
  execImpl = execFileSync,
} = {}) {
  if (!Array.isArray(newlyTriggered) || newlyTriggered.length === 0) {
    return [];
  }
  const sent = [];
  for (const alert of newlyTriggered) {
    const record = {
      ts: nowMs,
      machine: alert.machine,
      admit: alert.admit,
      breachDurationMs: alert.breachDurationMs,
      reasons: alert.reasons,
    };
    try {
      fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
      fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {}
    process.stderr.write(
      `[placement-alarm] ${alert.machine} paused admission after ${Math.round(alert.breachDurationMs / 1000)}s breach (${alert.reasons.join(', ')})\n`,
    );
    if (webhookUrl) {
      try {
        execImpl(
          'curl',
          [
            '-fsS',
            '-m',
            '5',
            '-H',
            'Content-Type: application/json',
            '-d',
            JSON.stringify({
              text: `[cairn-placement] ALARM on ${alert.machine}: ${alert.reasons.join(', ')} (admission paused)`,
            }),
            webhookUrl,
          ],
          { encoding: 'utf8', timeout: 7_000 },
        );
      } catch {}
    }
    sent.push(record);
  }
  return sent;
}

export async function runStressDrill({
  lanes = 6,
  jobKind = 'vitest',
  machines,
  checkProdHealth,
} = {}) {
  const profile = getJobProfile(jobKind);
  const state = normalizeMachineEntries(
    machines ?? [
      {
        name: 'tw-dev',
        cores: 8,
        totalMemMb: 32768,
        freeMemMb: 22528,
        load1: 1.5,
        prodReserveMb: DEFAULT_TW_DEV_PROD_RESERVE_MB,
        runningSlots: 0,
        available: true,
      },
      {
        name: 'macmini',
        cores: 10,
        totalMemMb: 16384,
        freeMemMb: 12288,
        load1: 1.2,
        prodReserveMb: 0,
        runningSlots: 0,
        available: true,
      },
    ],
  ).map((m) => ({ ...m }));

  const assignments = [];
  const counts = { 'tw-dev': 0, macmini: 0, wait: 0 };
  let minTwDevFreePct = 100;

  for (let lane = 1; lane <= lanes; lane += 1) {
    const decision = pickPlacementTarget({
      machines: state,
      jobKind,
      canSpillToMini: true,
    });
    counts[decision.target] = (counts[decision.target] ?? 0) + 1;

    if (decision.target !== 'wait') {
      const targetMachine = state.find((m) => m.name === decision.target);
      if (targetMachine) {
        targetMachine.runningSlots = (targetMachine.runningSlots ?? 0) + 1;
        targetMachine.freeMemMb = Math.max(0, targetMachine.freeMemMb - profile.jobMemMb);
        targetMachine.load1 = Number((targetMachine.load1 + profile.coresPerJob * 0.9).toFixed(2));
      }
    }

    const twDev = state.find((m) => m.name === 'tw-dev');
    if (twDev && twDev.totalMemMb > 0) {
      const pct = (twDev.freeMemMb / twDev.totalMemMb) * 100;
      if (pct < minTwDevFreePct) {
        minTwDevFreePct = pct;
      }
    }

    assignments.push({
      lane,
      target: decision.target,
      reason: decision.reason,
    });
  }

  let prodHealthStatus = 200;
  if (typeof checkProdHealth === 'function') {
    prodHealthStatus = await checkProdHealth();
  }

  const spreadAcrossBoth = counts['tw-dev'] > 0 && counts.macmini > 0;
  const twDevFreeAbove20Pct = minTwDevFreePct > 20;
  const prodHealthy = prodHealthStatus === 200;

  return {
    passed: spreadAcrossBoth && twDevFreeAbove20Pct && prodHealthy,
    lanes,
    jobKind,
    counts,
    minTwDevFreePct: Number(minTwDevFreePct.toFixed(2)),
    prodHealthStatus,
    spreadAcrossBoth,
    twDevFreeAbove20Pct,
    assignments,
  };
}

function parseCliArgs(argv) {
  const flags = {
    mode: null,
    kind: 'generic',
    canSpill: false,
    notify: false,
    json: false,
    windowHours: 24,
    lanes: 6,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--pick') {
      flags.mode = 'pick';
    } else if (arg === '--summary') {
      flags.mode = 'summary';
    } else if (arg === '--check-alarm') {
      flags.mode = 'check-alarm';
    } else if (arg === '--stress-drill') {
      flags.mode = 'stress-drill';
    } else if (arg === '--kind' && argv[i + 1]) {
      flags.kind = argv[i + 1];
      i += 1;
    } else if (arg === '--can-spill') {
      flags.canSpill = true;
    } else if (arg === '--notify') {
      flags.notify = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--window-hours' && argv[i + 1]) {
      flags.windowHours = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--lanes' && argv[i + 1]) {
      flags.lanes = Number(argv[i + 1]);
      i += 1;
    }
  }
  return flags;
}

function readJsonIfExists(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

async function defaultProdHealthCheck() {
  const healthUrl = process.env.PLACEMENT_PROD_HEALTH_URL;
  if (!healthUrl) {
    return 200;
  }
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
    return response.status;
  } catch {
    return 0;
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const flags = parseCliArgs(argv);
  const metricsPath =
    process.env.PLACEMENT_METRICS_PATH ?? path.join(os.tmpdir(), 'cairn-placement-metrics.jsonl');
  const alarmStatePath =
    process.env.PLACEMENT_ALARM_STATE_PATH ?? path.join(os.tmpdir(), 'cairn-placement-alarm.json');

  if (flags.mode === 'pick') {
    const nowMs = Date.now();
    const twDev = probeLocalTwDev();
    const mini = probeMacMiniCached({ nowMs });
    const alarm = syncAlarmState({ alarmStatePath, twDev, mini, nowMs });
    const twDevWithAdmit = {
      ...twDev,
      admit: alarm.state['tw-dev']?.admit ?? true,
    };
    const miniWithAdmit = {
      ...mini,
      admit: alarm.state.macmini?.admit ?? true,
    };
    const decision = pickPlacementTarget({
      machines: [twDevWithAdmit, miniWithAdmit],
      jobKind: flags.kind,
      canSpillToMini: flags.canSpill,
    });
    recordPlacementMetric(metricsPath, {
      ts: nowMs,
      target: decision.target,
      jobKind: flags.kind,
      canSpill: flags.canSpill,
      waitMs: 0,
      twDevLoad: twDev.load1,
      twDevFreeMb: twDev.freeMemMb,
      miniLoad: mini.available ? mini.load1 : null,
      miniFreeMb: mini.available ? mini.freeMemMb : null,
      alarmTriggered: alarm.alarmTriggered,
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
    } else {
      process.stdout.write(`${decision.target}\n`);
    }
    return decision;
  }

  if (flags.mode === 'summary') {
    const windowHours =
      Number.isFinite(flags.windowHours) && flags.windowHours > 0 ? flags.windowHours : 24;
    const sinceMs = Date.now() - windowHours * 3600 * 1000;
    const summary = summarizePlacementMetrics(metricsPath, sinceMs);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(
        `events=${summary.totalEvents} tw-dev=${summary.dispatchedCounts['tw-dev']} macmini=${summary.dispatchedCounts.macmini} wait=${summary.dispatchedCounts.wait} longestWaitMs=${summary.longestQueueWaitMs} alarms=${summary.alarmCount}\n`,
      );
    }
    return summary;
  }

  if (flags.mode === 'check-alarm') {
    const nowMs = Date.now();
    const twDev = probeLocalTwDev();
    const mini = probeMacMiniCached({ nowMs, forceRefresh: true });
    const alarm = syncAlarmState({ alarmStatePath, twDev, mini, nowMs });
    reapRunawayTestRunners();
    reapStaleMiniWorktrees({ nowMs });

    if ((flags.notify || process.env.PLACEMENT_NOTIFY === '1') && alarm.newlyTriggered.length > 0) {
      notifyPlacementAlarms({ newlyTriggered: alarm.newlyTriggered, nowMs });
    }
    if (alarm.alarmTriggered) {
      recordPlacementMetric(metricsPath, {
        ts: nowMs,
        target: 'alarm',
        jobKind: 'monitor',
        waitMs: 0,
        twDevLoad: twDev.load1,
        twDevFreeMb: twDev.freeMemMb,
        miniLoad: mini.available ? mini.load1 : null,
        miniFreeMb: mini.available ? mini.freeMemMb : null,
        alarmTriggered: true,
      });
    }

    const payload = {
      ts: nowMs,
      alarmTriggered: alarm.alarmTriggered,
      newlyTriggered: alarm.newlyTriggered,
      alerts: alarm.alerts,
      machines: alarm.state,
    };

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else if (payload.alarmTriggered) {
      process.stdout.write(
        `ALARM ${payload.alerts.map((a) => `${a.machine}(${a.reasons.join(',')})`).join(' ')}\n`,
      );
    } else {
      process.stdout.write('OK\n');
    }
    return payload;
  }

  if (flags.mode === 'stress-drill') {
    const lanes = Number.isFinite(flags.lanes) && flags.lanes > 0 ? flags.lanes : 6;
    const result = await runStressDrill({
      lanes,
      jobKind: flags.kind,
      checkProdHealth: defaultProdHealthCheck,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `passed=${result.passed} tw-dev=${result.counts['tw-dev']} macmini=${result.counts.macmini} wait=${result.counts.wait} minTwDevFreePct=${result.minTwDevFreePct}% prodHealth=${result.prodHealthStatus}\n`,
      );
    }
    if (!result.passed) {
      process.exitCode = 1;
    }
    return result;
  }

  process.stderr.write(
    'Usage: placement.mjs --pick --kind <vitest|e2e|build|typecheck|generic> [--can-spill] [--json] | --summary [--window-hours 24] [--json] | --check-alarm [--json] | --stress-drill [--lanes 6] [--json]\n',
  );
  process.exitCode = 2;
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli(process.argv.slice(2));
}
