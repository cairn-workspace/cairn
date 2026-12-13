#!/usr/bin/env node
/**
 * Unknown-bug discovery suite (s185): five complementary unattended sources
 * 1. log_intake         — redacted runner/server warn/error/stderr structured log events -> s174 intake
 * 2. invariant_monkey   — seeded random walk checking global UI & Coordinator invariants with replay seed
 * 3. assumption_matrix  — pairwise matrix across Cairn's 10 environmental assumptions
 * 4. differential_runs  — cross-OS (Linux vs macOS) & cross-runtime outcome diffing
 * 5. class_sweep        — repo-wide sibling pattern sweep on every bug class
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { redactString } from './agent-passage.mjs';
import { computeFingerprint, normalizeFailureText } from './self-use-failure-intake.mjs';

export const UNKNOWN_BUG_SOURCES = [
  'log_intake',
  'invariant_monkey',
  'assumption_matrix',
  'differential_runs',
  'class_sweep',
];

export const FOUR_WEEKS_MS = 28 * 24 * 60 * 60 * 1000;
export const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// ─── Source 1: Log intake ────────────────────────────────────────────────────

const RAW_LOG_ERROR_RE =
  /\b(?:error|err|warn|warning|fatal|unhandled|exception|enoent|eacces|econnrefused|etimedout|enospc|timed out|failed|crash|panic)\b/i;

export function parseStructuredLogEvents(jsonlPaths = [], rawLogPaths = [], { sinceMs = 0 } = {}) {
  const events = [];

  for (const filePath of jsonlPaths) {
    if (!filePath || !existsSync(filePath)) continue;
    const lines = readFileSync(filePath, 'utf8').split('\n');
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        const atMs = Date.parse(obj.at ?? '');
        if (Number.isFinite(atMs) && atMs < sinceMs) continue;
        const msg = redactString(String(obj.message ?? obj.msg ?? '')).trim();
        if (!msg) continue;
        const level = String(obj.level ?? 'error').toLowerCase();
        if (!['warn', 'error', 'stderr', 'fatal'].includes(level)) continue;
        const normalized = normalizeFailureText(msg);
        events.push({
          source: 'log_intake',
          origin: obj.source ?? 'runner',
          level,
          message: msg,
          normalized,
          fingerprint: computeFingerprint('log_intake', normalized),
          at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : new Date().toISOString(),
          filePath,
        });
      } catch {
        // Ignore malformed lines
      }
    }
  }

  for (const filePath of rawLogPaths) {
    if (!filePath || !existsSync(filePath)) continue;
    const lines = readFileSync(filePath, 'utf8').split('\n').slice(-400);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || !RAW_LOG_ERROR_RE.test(trimmed)) continue;
      const redacted = redactString(trimmed);
      const normalized = normalizeFailureText(redacted);
      events.push({
        source: 'log_intake',
        origin: 'daemon_log',
        level: /\bwarn/i.test(redacted) ? 'warn' : 'error',
        message: redacted.slice(0, 600),
        normalized,
        fingerprint: computeFingerprint('log_intake', normalized),
        at: new Date().toISOString(),
        filePath,
      });
    }
  }

  return events;
}

// ─── Source 2: Invariant monkey ──────────────────────────────────────────────

export const RAW_ERROR_LEAK_PATTERNS = [
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError):/,
  /\bECONNREFUSED\b|\bENOENT\b|\bETIMEDOUT\b|\bSQLITE_[A-Z_]+\b/,
  /^\s*at\s+\S+\s+\([^)]+:\d+:\d+\)/m,
  /\{"error"\s*:\s*"[^"]+"\s*,\s*"stack"\s*:/,
];

export const MULTILINGUAL_ROUNDTRIP_PROBES = [
  '修复中文搜索与邮件发送',
  'Mixed 中文 + English 123',
  'Emoji round-trip 🚀✅📧🔥',
];

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function checkMonkeyInvariants(snapshot, { maxLoadingMs = 15_000 } = {}) {
  const violations = [];
  if (Array.isArray(snapshot.consoleErrors) && snapshot.consoleErrors.length > 0) {
    violations.push({
      invariant: 'no_console_error',
      detail: redactString(snapshot.consoleErrors[0]),
    });
  }
  if (Array.isArray(snapshot.pageErrors) && snapshot.pageErrors.length > 0) {
    violations.push({
      invariant: 'no_uncaught_exception',
      detail: redactString(snapshot.pageErrors[0]),
    });
  }
  const visibleText = String(snapshot.visibleText ?? '');
  for (const re of RAW_ERROR_LEAK_PATTERNS) {
    const m = visibleText.match(re);
    if (m) {
      violations.push({
        invariant: 'no_raw_error_text_c5',
        detail: `raw error text leaked into UI: ${redactString(m[0])}`,
      });
      break;
    }
  }
  if (typeof snapshot.loadingDurationMs === 'number' && snapshot.loadingDurationMs > maxLoadingMs) {
    violations.push({
      invariant: 'bounded_loading_time',
      detail: `loading indicator stuck for ${snapshot.loadingDurationMs}ms (> ${maxLoadingMs}ms)`,
    });
  }
  if (
    typeof snapshot.viewportWidth === 'number' &&
    snapshot.viewportWidth <= 390 &&
    typeof snapshot.scrollWidth === 'number' &&
    snapshot.scrollWidth > snapshot.viewportWidth
  ) {
    violations.push({
      invariant: 'no_overflow_390px',
      detail: `horizontal overflow at ${snapshot.viewportWidth}px (scrollWidth=${snapshot.scrollWidth})`,
    });
  }
  if (snapshot.roundTripInput !== undefined && snapshot.roundTripOutput !== undefined) {
    const expected = String(snapshot.roundTripInput).normalize('NFC');
    const actual = String(snapshot.roundTripOutput).normalize('NFC');
    if (expected !== actual) {
      violations.push({
        invariant: 'unicode_round_trip',
        detail: `input round-trip mismatch: expected "${expected}" got "${actual}"`,
      });
    }
  }
  return violations;
}

export async function runInvariantMonkey({
  seed = 18501,
  steps = 20,
  stepExecutor,
  maxLoadingMs = 15_000,
}) {
  const rng = mulberry32(seed);
  const actions = [
    'open_chief',
    'open_board',
    'open_settings',
    'send_unicode_probe',
    'switch_viewport_390',
    'reload_current_route',
  ];
  const violations = [];
  for (let i = 0; i < steps; i += 1) {
    const action = actions[Math.floor(rng() * actions.length)];
    const probe =
      action === 'send_unicode_probe'
        ? MULTILINGUAL_ROUNDTRIP_PROBES[Math.floor(rng() * MULTILINGUAL_ROUNDTRIP_PROBES.length)]
        : undefined;
    const snapshot = await stepExecutor({ step: i, action, probe, seed });
    const stepViolations = checkMonkeyInvariants(snapshot, { maxLoadingMs });
    for (const v of stepViolations) {
      const normalized = normalizeFailureText(`${v.invariant}:${v.detail}`);
      violations.push({
        source: 'invariant_monkey',
        seed,
        step: i,
        action,
        invariant: v.invariant,
        detail: v.detail,
        fingerprint: computeFingerprint('invariant_monkey', normalized),
        replayCommand: `node scripts/ops/unknown-bugs-runner.mjs --source invariant_monkey --seed ${seed}`,
      });
    }
  }
  return { seed, steps, violations };
}

// ─── Source 3: Assumption-breaking matrix ────────────────────────────────────

export const ENVIRONMENTAL_ASSUMPTIONS = [
  { id: 'text_script', values: ['ascii', 'cjk_emoji_rtl'] },
  { id: 'path_layout', values: ['standard', 'spaces_and_unicode_paths'] },
  { id: 'os', values: ['linux', 'macos'] },
  { id: 'disk_full', values: ['plenty', 'enospc_low_disk'] },
  { id: 'offline', values: ['online', 'offline_drop'] },
  { id: 'sleep_wake', values: ['awake', 'suspended_wake'] },
  { id: 'clock_skew', values: ['synced', 'skew_plus_5m'] },
  { id: 'timezone', values: ['UTC', 'Asia/Shanghai'] },
  { id: 'restart_mid_op', values: ['steady', 'restart_mid_turn'] },
  { id: 'concurrent_clients', values: ['single_client', 'two_clients_simultaneous'] },
];

/**
 * Generates a compact covering array where every pair of non-default (assumption=stress)
 * values across all 10 assumptions is exercised in at least one test case.
 */
export function buildPairwiseAssumptionMatrix(assumptions = ENVIRONMENTAL_ASSUMPTIONS) {
  const cases = [];
  const defaults = Object.fromEntries(assumptions.map((a) => [a.id, a.values[0]]));

  // Pairwise greedy cover over all (i, j) stress pairs
  const uncovered = new Set();
  for (let i = 0; i < assumptions.length; i += 1) {
    for (let j = i + 1; j < assumptions.length; j += 1) {
      uncovered.add(`${i}:${j}`);
    }
  }

  let caseIndex = 0;
  while (uncovered.size > 0) {
    const active = new Set();
    for (const pair of uncovered) {
      const [iStr, jStr] = pair.split(':');
      const i = Number(iStr);
      const j = Number(jStr);
      if (active.size === 0) {
        active.add(i);
        active.add(j);
      } else if (active.size < 4) {
        active.add(i);
        if (active.size < 4) active.add(j);
      }
    }
    const combo = { ...defaults };
    const stressed = [];
    for (const idx of [...active].sort((a, b) => a - b)) {
      const a = assumptions[idx];
      combo[a.id] = a.values[1];
      stressed.push(a.id);
    }
    for (const i of active) {
      for (const j of active) {
        if (i < j) uncovered.delete(`${i}:${j}`);
      }
    }
    caseIndex += 1;
    cases.push({
      id: `pair-${String(caseIndex).padStart(2, '0')}`,
      stressed,
      env: combo,
    });
  }
  return cases;
}

export async function runAssumptionMatrix({
  matrix = buildPairwiseAssumptionMatrix(),
  scenarioRunner,
}) {
  const findings = [];
  for (const testCase of matrix) {
    const result = await scenarioRunner(testCase);
    if (!result?.ok) {
      const msg = redactString(String(result?.error ?? 'assumption scenario failed'));
      const normalized = normalizeFailureText(`${testCase.stressed.join('+')}:${msg}`);
      findings.push({
        source: 'assumption_matrix',
        caseId: testCase.id,
        stressed: testCase.stressed,
        error: msg,
        fingerprint: computeFingerprint('assumption_matrix', normalized),
      });
    }
  }
  return { totalCases: matrix.length, findings };
}

// ─── Source 4: Differential runs ─────────────────────────────────────────────

export function normalizeDifferentialOutcome(outcome) {
  return {
    exitCode: outcome?.exitCode ?? null,
    status: String(outcome?.status ?? 'unknown'),
    hasPathLeak: /\/Users\/[^/\s]+\/|\/home\/[^/\s]+\//.test(String(outcome?.payload ?? '')),
    normalizedPayload: normalizeFailureText(String(outcome?.payload ?? '')),
  };
}

export function compareDifferentialRuns(runs = []) {
  const diffs = [];
  if (runs.length < 2) return diffs;
  const baseline = runs[0];
  const baseNorm = normalizeDifferentialOutcome(baseline);

  for (let i = 1; i < runs.length; i += 1) {
    const candidate = runs[i];
    const candNorm = normalizeDifferentialOutcome(candidate);
    const reasons = [];
    if (baseNorm.exitCode !== candNorm.exitCode) {
      reasons.push(`exitCode ${baseNorm.exitCode} vs ${candNorm.exitCode}`);
    }
    if (baseNorm.status !== candNorm.status) {
      reasons.push(`status ${baseNorm.status} vs ${candNorm.status}`);
    }
    if (baseNorm.hasPathLeak !== candNorm.hasPathLeak) {
      reasons.push(`host_path_leak ${baseNorm.hasPathLeak} vs ${candNorm.hasPathLeak}`);
    }
    if (baseNorm.normalizedPayload !== candNorm.normalizedPayload) {
      reasons.push('normalized_payload_mismatch');
    }
    if (reasons.length > 0) {
      const detail = `${baseline.label} vs ${candidate.label}: ${reasons.join(', ')}`;
      diffs.push({
        source: 'differential_runs',
        baseline: baseline.label,
        candidate: candidate.label,
        reasons,
        detail,
        fingerprint: computeFingerprint('differential_runs', normalizeFailureText(detail)),
      });
    }
  }
  return diffs;
}

// ─── Source 5: Class sweep ───────────────────────────────────────────────────

export const DEFAULT_CLASS_SWEEP_RULES = [
  {
    id: 'hardcoded-user-home-path',
    description: 'Hardcoded /Users/<name>/ or /home/<name>/ path in runtime source',
    pattern: /(['"`])\/(?:Users|home)\/[a-zA-Z0-9._-]+\//,
    includeDirs: [
      'apps/server/src',
      'apps/daemon/src',
      'packages/shared/src',
      'packages/oar-runtime/src',
    ],
  },
  {
    id: 'ascii-only-text-tokenize',
    description: 'ASCII-only [a-z0-9] text tokenizer regex (sibling of s184)',
    pattern: /\/\[\^a-z0-9[^\]]*\]\/[gi]*/,
    includeDirs: ['apps/server/src', 'packages/oar-runtime/src'],
  },
];

function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(full, out);
    else if (/\.(?:ts|tsx|mjs|js|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function runClassSweep({
  repoRoot,
  rules = DEFAULT_CLASS_SWEEP_RULES,
  allowlist = new Set(),
}) {
  const findings = [];
  for (const rule of rules) {
    for (const relDir of rule.includeDirs) {
      const files = walkSourceFiles(join(repoRoot, relDir));
      for (const fullPath of files) {
        const rel = relative(repoRoot, fullPath).replaceAll('\\', '/');
        if (allowlist.has(`${rule.id}:${rel}`)) continue;
        const lines = readFileSync(fullPath, 'utf8').split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          if (/^\s*\/\//.test(line)) continue;
          if (rule.pattern.test(line)) {
            const detail = `${rule.id} at ${rel}:${i + 1}`;
            findings.push({
              source: 'class_sweep',
              ruleId: rule.id,
              file: rel,
              line: i + 1,
              detail,
              fingerprint: computeFingerprint('class_sweep', normalizeFailureText(detail)),
            });
          }
        }
      }
    }
  }
  return { rulesChecked: rules.length, findings };
}

// ─── Weekly Ledger & 4-week Lifecycle Summary ────────────────────────────────

export function appendUnknownBugLedger(ledgerPath, entry) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const record = {
    at: entry.at ?? new Date().toISOString(),
    source: entry.source,
    bugsFound: Number(entry.bugsFound ?? 0),
    seededCaught: Number(entry.seededCaught ?? 0),
    fingerprints: Array.isArray(entry.fingerprints) ? entry.fingerprints : [],
  };
  appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`);
  return record;
}

export function readUnknownBugLedger(ledgerPath) {
  if (!ledgerPath || !existsSync(ledgerPath)) return [];
  const entries = [];
  for (const line of readFileSync(ledgerPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {}
  }
  return entries;
}

export function summarizeUnknownBugsSources(entries = [], { nowMs = Date.now() } = {}) {
  const weekCutoff = nowMs - ONE_WEEK_MS;
  const fourWeekCutoff = nowMs - FOUR_WEEKS_MS;

  const bySource = {};
  for (const src of UNKNOWN_BUG_SOURCES) {
    bySource[src] = {
      source: src,
      bugsThisWeek: 0,
      bugsLast4Weeks: 0,
      seededCaughtThisWeek: 0,
      runsLast4Weeks: 0,
      reviewNeeded: false,
    };
  }

  for (const entry of entries) {
    const src = entry?.source;
    if (!bySource[src]) continue;
    const ts = Date.parse(entry.at ?? '');
    if (!Number.isFinite(ts)) continue;
    if (ts >= fourWeekCutoff) {
      bySource[src].runsLast4Weeks += 1;
      bySource[src].bugsLast4Weeks += Number(entry.bugsFound ?? 0);
    }
    if (ts >= weekCutoff) {
      bySource[src].bugsThisWeek += Number(entry.bugsFound ?? 0);
      bySource[src].seededCaughtThisWeek += Number(entry.seededCaught ?? 0);
    }
  }

  for (const src of UNKNOWN_BUG_SOURCES) {
    const row = bySource[src];
    row.reviewNeeded = row.runsLast4Weeks >= 4 && row.bugsLast4Weeks === 0;
  }

  return {
    sources: UNKNOWN_BUG_SOURCES.map((s) => bySource[s]),
    totalBugsThisWeek: UNKNOWN_BUG_SOURCES.reduce((acc, s) => acc + bySource[s].bugsThisWeek, 0),
  };
}

export function formatUnknownBugsSection(summary) {
  const lines = ['11 unknown-bug discovery (7d per source, 4w zero-yield review):'];
  for (const row of summary?.sources ?? []) {
    const flag = row.reviewNeeded ? ' [REVIEW: 0 bugs in 4w]' : '';
    lines.push(
      `   - ${row.source}: ${row.bugsThisWeek}/wk (4w=${row.bugsLast4Weeks}, seeded=${row.seededCaughtThisWeek})${flag}`,
    );
  }
  return lines;
}
