import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildEvalBugIssues,
  createGhIssueAdapter,
  fingerprintFailureBucket,
  syncEvalBugIssues,
} from './issues.mjs';

export { buildEvalBugIssues, fingerprintFailureBucket, syncEvalBugIssues };

export const IMMUTABLE_EVOLVER_PREFIXES = [
  'eval/',
  'scripts/ops/evolver/',
  'scripts/ops/landing/land.mjs',
  '.github/workflows/',
];

export function checkPatchAllowed(changedPaths) {
  const blocked = [];
  for (const raw of changedPaths) {
    const normalized = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
    if (IMMUTABLE_EVOLVER_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
      blocked.push(normalized);
    }
  }
  return { allowed: blocked.length === 0, blocked };
}

export function buildFailureMap(scorecards) {
  const buckets = new Map();
  for (const card of scorecards) {
    const suite = card.suite ?? 'unknown';
    const items = Array.isArray(card.results)
      ? card.results.map((item) => ({
          id: item.caseId,
          where: item.dimension ?? item.quadrant ?? item.family ?? 'general',
          failed: item.passed !== true && item.infraError !== true,
          reasons: item.reasons,
        }))
      : Array.isArray(card.cases)
        ? card.cases.map((item) => ({
            id: item.id,
            where: item.category ?? 'general',
            failed: item.verdict === 'FAIL',
            reasons: item.reasons,
          }))
        : [];
    for (const item of items) {
      if (!item.failed) continue;
      const where = item.where;
      const reasons =
        Array.isArray(item.reasons) && item.reasons.length > 0 ? item.reasons : ['failed'];
      for (const reason of reasons) {
        const why = String(reason).split(':')[0].trim() || 'failed';
        const key = `${suite}|${where}|${why}`;
        const existing = buckets.get(key) ?? {
          suite,
          where,
          why,
          count: 0,
          caseIds: [],
        };
        existing.count += 1;
        if (item.id && !existing.caseIds.includes(item.id)) {
          existing.caseIds.push(item.id);
        }
        buckets.set(key, existing);
      }
    }
  }
  return [...buckets.values()].sort((a, b) => b.count - a.count || a.why.localeCompare(b.why));
}

export function evaluateCandidateGate(baseline, candidate) {
  const basePass = baseline.passRate ?? 0;
  const candPass = candidate.passRate ?? 0;
  const baseHoldout = baseline.holdoutPassRate ?? basePass;
  const candHoldout = candidate.holdoutPassRate ?? candPass;
  const delta = candPass - basePass;
  const holdoutRegression = candHoldout < baseHoldout;
  const accepted = delta > 0 && !holdoutRegression;
  return {
    accepted,
    delta: Number(delta.toFixed(4)),
    holdoutRegression,
    reason: holdoutRegression
      ? 'rejected: holdout regression'
      : delta <= 0
        ? 'rejected: no pass-rate gain'
        : 'accepted: positive gain with zero holdout regression',
  };
}

async function main() {
  const args = process.argv.slice(2);
  const inputs = [];
  let outPath = null;
  let emitIssues = false;
  let dryRunIssues = false;
  let repo = process.env.GITHUB_REPOSITORY ?? 'cairn-workspace/cairn';
  let minCount = 1;
  let model = process.env.CAIRN_EVAL_MODEL ?? 'unspecified';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--scorecard' && args[i + 1]) inputs.push(args[++i]);
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i];
    else if (args[i] === '--emit-issues') emitIssues = true;
    else if (args[i] === '--dry-run-issues') dryRunIssues = true;
    else if (args[i] === '--repo' && args[i + 1]) repo = args[++i];
    else if (args[i] === '--min-count' && args[i + 1]) minCount = Number(args[++i]) || 1;
    else if (args[i] === '--model' && args[i + 1]) model = args[++i];
  }
  const scorecards = inputs.map((file) => JSON.parse(readFileSync(file, 'utf8')));
  const failureMap = buildFailureMap(scorecards);
  const issuePayloads = buildEvalBugIssues(failureMap, {
    minCount,
    model,
    commitSha: process.env.GITHUB_SHA ?? null,
  });
  let issueActions = null;
  if (emitIssues || dryRunIssues) {
    issueActions = await syncEvalBugIssues(issuePayloads, {
      ...createGhIssueAdapter(repo),
      dryRun: dryRunIssues,
    });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    scorecardCount: scorecards.length,
    failureBuckets: failureMap.length,
    failureMap,
    ...(issueActions !== null ? { issueActions } : {}),
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath !== null) writeFileSync(outPath, json);
  process.stdout.write(json);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
