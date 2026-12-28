import { readFileSync, writeFileSync } from "node:fs";
const outDir = process.argv[2];
const state = JSON.parse(readFileSync(`${outDir}/qa-state.json`, "utf8"));
const slowPosts = state.received.filter((r) => r.message.includes("SLOW"));
const flakyPosts = state.received.filter((r) => r.message.includes("FLAKY"));
const slowRow = state.rows.find((r) => slowPosts.some((p) => p.reportId === r.reportId));
const flakyRow = state.rows.find((r) => flakyPosts.some((p) => p.reportId === r.reportId));
const assertions = {
  slowRowSent: slowRow?.status === "sent" && slowRow.issueNumber === 4321 && slowRow.issueUrl === "https://github.com/cairn-workspace/cairn/issues/4321",
  slowAttempts1: slowRow?.attempts === 1,
  slowRelayPostOnceDespiteDoublePress: slowPosts.length === 1,
  flakyRowEventuallySentAfterRetry: flakyRow?.status === "sent" && flakyRow.issueNumber === 4322,
  flakyAttempts2: flakyRow?.attempts === 2,
  flakyRetryReusedSameReportId: flakyPosts.length === 2 && flakyPosts[0].reportId === flakyPosts[1].reportId && flakyPosts[0].reportId === flakyRow?.reportId,
  includeLogsAttached: state.checks.logsCollected === true,
  noBearerSecretLeakedToRelay: state.checks.secretBearerLeaked === false,
  noEnvSecretLeakedToRelay: state.checks.secretEnvLeaked === false,
  fingerprintsComputed: Boolean(slowRow?.fingerprint?.startsWith("fp_")) && Boolean(flakyRow?.fingerprint?.startsWith("fp_")),
};
const ok = Object.values(assertions).every((v) => v === true);
const summary = { ok, assertions, slowRow, flakyRow, slowPostCount: slowPosts.length, flakyPostCount: flakyPosts.length, stateChecks: state.checks };
writeFileSync(`${outDir}/qa-assertions.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
if (!ok) process.exit(1);
