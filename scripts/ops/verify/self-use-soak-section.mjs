import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_SOAK_HISTORY = join(homedir(), '.local/state/cairn/soak/history.json');
const MAX_HISTORY_RUNS = 90;
const RECENT_LIMIT = 7;

/** Read recorded agent soak runs; a missing file returns an empty list. */
export function readSoakHistory(path = DEFAULT_SOAK_HISTORY) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed.runs) ? parsed.runs : [];
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

/** Atomically append a soak run to the history file, keeping the newest runs. */
export function appendSoakHistory(run, path = DEFAULT_SOAK_HISTORY) {
  const existing = readSoakHistory(path);
  const runs = [...existing, run].slice(-MAX_HISTORY_RUNS);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ schema: 'agent-soak-history/1', runs }, null, 2)}\n`);
  renameSync(tmp, path);
  return runs;
}

/** Summarize the last N soak runs for the daily scorecard. */
export function soakSection(runs, limit = RECENT_LIMIT) {
  const recent = runs.slice(-limit).map((run) => {
    const findings = Array.isArray(run.findings)
      ? run.findings.map((f) => ({
          invariant: f.invariant,
          step: f.step ?? null,
          detail: f.detail ?? '',
          reproCommand: f.reproCommand ?? '',
        }))
      : [];
    return {
      at: run.startedAt,
      mode: run.mode ?? 'synthetic',
      verdict: run.verdict,
      durationMs: run.durationMs ?? 0,
      stepsCompleted: run.stepsCompleted ?? 0,
      featuresCovered: run.featuresCovered ?? 0,
      featuresTotal: run.featuresTotal ?? 0,
      faultsInjected: run.faultsInjected ?? 0,
      faultKindsCovered: Array.isArray(run.faultKindsCovered) ? run.faultKindsCovered : [],
      findingsCount: findings.length,
      findings,
      maxTauriIdleRssMb: run.maxTauriIdleRssMb ?? null,
      maxServerRssMb: run.maxServerRssMb ?? null,
      serverRssGrowthRatio: run.serverRssGrowthRatio ?? null,
      orphanCount: typeof run.orphanCount === 'number' ? run.orphanCount : null,
      blankScreenCount: typeof run.blankScreenCount === 'number' ? run.blankScreenCount : null,
      stuckTaskCount: typeof run.stuckTaskCount === 'number' ? run.stuckTaskCount : null,
      splitPaneAnomalyCount:
        typeof run.splitPaneAnomalyCount === 'number' ? run.splitPaneAnomalyCount : null,
      crashCount: typeof run.crashCount === 'number' ? run.crashCount : null,
      issueSync: run.issueSync
        ? {
            created: run.issueSync.created?.length ?? 0,
            updated: run.issueSync.updated?.length ?? 0,
            capped: run.issueSync.cappedCount ?? 0,
          }
        : null,
      seed: run.seed ?? null,
    };
  });
  const latest = recent.at(-1) ?? null;
  return {
    runsRecorded: runs.length,
    latestMode: latest?.mode ?? null,
    latestVerdict: latest?.verdict ?? null,
    latestFaultKindsCovered: latest?.faultKindsCovered ?? [],
    latestServerRssGrowthRatio: latest?.serverRssGrowthRatio ?? null,
    latestOrphanCount: latest?.orphanCount ?? null,
    latestFindings: latest?.findings ?? [],
    recent,
  };
}

export function formatSoakSection(section) {
  if (!section || section.runsRecorded === 0) {
    return ['8 agent soak: no run recorded yet (nightly verify-stack timer)'];
  }
  const marks = section.recent
    .map((r) => {
      const tag = r.verdict === 'pass' ? 'pass' : `FAIL(${r.findingsCount})`;
      const hrs =
        r.durationMs >= 600_000
          ? `${(r.durationMs / 3_600_000).toFixed(1)}h`
          : `${Math.round(r.durationMs / 1000)}s`;
      const modePrefix = r.mode === 'verify-stack' ? 'live:' : '';
      return `${modePrefix}${tag}[${hrs},${r.featuresCovered}/${r.featuresTotal}]`;
    })
    .join(' ');
  const latest = section.recent.at(-1);
  const extras = [];
  if (latest && latest.maxTauriIdleRssMb !== null) {
    extras.push(`latest max Tauri idle RSS ${latest.maxTauriIdleRssMb.toFixed(1)} MB`);
  }
  if (latest && latest.serverRssGrowthRatio !== null) {
    const peak =
      latest.maxServerRssMb !== null ? ` (peak ${latest.maxServerRssMb.toFixed(1)} MB)` : '';
    extras.push(`server RSS ${latest.serverRssGrowthRatio.toFixed(2)}x${peak}`);
  }
  if (latest && latest.orphanCount !== null) {
    extras.push(`orphans ${latest.orphanCount}`);
  }
  if (latest && Array.isArray(latest.faultKindsCovered) && latest.faultKindsCovered.length > 0) {
    extras.push(`faults ${latest.faultKindsCovered.length}/5`);
  }
  const extraPart = extras.length > 0 ? `; ${extras.join(', ')}` : '';
  return ['8 agent soak (last 7 runs, oldest first):', `   ${marks}${extraPart}`];
}
