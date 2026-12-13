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
  const recent = runs.slice(-limit).map((run) => ({
    at: run.startedAt,
    verdict: run.verdict,
    durationMs: run.durationMs ?? 0,
    stepsCompleted: run.stepsCompleted ?? 0,
    featuresCovered: run.featuresCovered ?? 0,
    featuresTotal: run.featuresTotal ?? 0,
    faultsInjected: run.faultsInjected ?? 0,
    findingsCount: Array.isArray(run.findings) ? run.findings.length : 0,
    maxTauriIdleRssMb: run.maxTauriIdleRssMb ?? null,
    seed: run.seed ?? null,
  }));
  return { runsRecorded: runs.length, recent };
}

export function formatSoakSection(section) {
  if (!section || section.runsRecorded === 0) {
    return ['8 agent soak: no run recorded yet (nightly 8h timer on tw-dev)'];
  }
  const marks = section.recent
    .map((r) => {
      const tag = r.verdict === 'pass' ? 'pass' : `FAIL(${r.findingsCount})`;
      const hrs =
        r.durationMs >= 600_000
          ? `${(r.durationMs / 3_600_000).toFixed(1)}h`
          : `${Math.round(r.durationMs / 1000)}s`;
      return `${tag}[${hrs},${r.featuresCovered}/${r.featuresTotal}]`;
    })
    .join(' ');
  const latest = section.recent.at(-1);
  const rssPart =
    latest && latest.maxTauriIdleRssMb !== null
      ? `; latest max Tauri idle RSS ${latest.maxTauriIdleRssMb.toFixed(1)} MB`
      : '';
  return ['8 agent soak (last 7 runs, oldest first):', `   ${marks}${rssPart}`];
}
