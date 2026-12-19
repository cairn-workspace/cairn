#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AUTO_FAILURE_LABEL,
  AUTO_FAILURE_LABEL_COLOR,
  AUTO_FAILURE_LABEL_DESCRIPTION,
  computeFingerprint,
  createGhIssueClient,
  DEFAULT_REPO,
  decideFiling,
  indexClosedIssues,
  normalizeFailureText,
  parseAutoFailureMarker,
  parsePreviousCount,
} from '../verify/self-use-failure-intake.mjs';

export function parseGateArgs(argv) {
  let outDir = '';
  let dmgDir = '';
  let skipPack = process.env.CAIRN_PREVIEW_GATE_SKIP_PACK === '1';
  let repo = process.env.GATE_REPO || process.env.GITHUB_REPOSITORY || DEFAULT_REPO;
  let sha = process.env.BUILD_SHA || process.env.GITHUB_SHA || 'unknown';
  let channel = process.env.DESKTOP_CHANNEL || 'preview';
  let dryRunIssues = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out-dir' && argv[i + 1]) outDir = resolve(argv[++i]);
    else if (arg === '--dmg-dir' && argv[i + 1]) dmgDir = resolve(argv[++i]);
    else if (arg === '--skip-pack') skipPack = true;
    else if (arg === '--repo' && argv[i + 1]) repo = argv[++i];
    else if (arg === '--sha' && argv[i + 1]) sha = argv[++i];
    else if (arg === '--channel' && argv[i + 1]) channel = argv[++i];
    else if (arg === '--dry-run-issues') dryRunIssues = true;
  }

  return { outDir, dmgDir, skipPack, repo, sha, channel, dryRunIssues };
}

export function verifyPreviewArtifacts(dmgDir) {
  if (!dmgDir) return { checked: false, dmgs: [], archives: [], sigs: [] };
  if (!existsSync(dmgDir)) {
    throw new Error(`preview_artifact_missing: artifact directory does not exist: ${dmgDir}`);
  }
  const entries = readdirSync(dmgDir);
  const dmgs = entries.filter((f) => f.endsWith('.dmg'));
  const archives = entries.filter((f) => f.endsWith('.app.tar.gz'));
  const sigs = entries.filter((f) => f.endsWith('.app.tar.gz.sig'));

  if (dmgs.length === 0) {
    throw new Error(`preview_artifact_missing: no .dmg bundle found under ${dmgDir}`);
  }
  if (archives.length === 0) {
    throw new Error(
      `preview_artifact_missing: no .app.tar.gz updater bundle found under ${dmgDir}`,
    );
  }
  if (sigs.length === 0) {
    throw new Error(`preview_artifact_missing: no .app.tar.gz.sig signature found under ${dmgDir}`);
  }
  for (const name of [...dmgs, ...archives, ...sigs]) {
    const size = statSync(join(dmgDir, name)).size;
    if (size === 0) {
      throw new Error(`preview_artifact_corrupt: empty release artifact ${name} in ${dmgDir}`);
    }
  }
  return { checked: true, dmgs, archives, sigs };
}

function readSoakReport(outDir) {
  const reportPath = join(outDir, 'report.json');
  if (!existsSync(reportPath)) return null;
  try {
    return JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    return null;
  }
}

export function buildGateFailureFingerprint(failedStage, errorMessage) {
  const normalized = normalizeFailureText(`${failedStage || 'unknown'}: ${errorMessage || ''}`);
  return {
    normalized,
    fingerprint: computeFingerprint('preview_onboarding_gate', normalized),
  };
}

function renderGateIssueBody({
  fingerprint,
  channel,
  sha,
  failedStage,
  errorMessage,
  count,
  lastSeenIso,
  regressionOf = null,
}) {
  return [
    `<!-- cairn-auto-failure:v1 fingerprint=${fingerprint} last_seen=${lastSeenIso} -->`,
    `## Desktop ${channel} Onboarding Release Gate Failure`,
    '',
    `- **Failed stage:** \`${failedStage || 'unknown'}\``,
    `- **Commit SHA:** \`${sha}\``,
    `- **Cumulative count:** ${count}`,
    `- **Last seen:** ${lastSeenIso}`,
    `- **Fingerprint:** \`${fingerprint}\``,
    ...(regressionOf
      ? [`- **Regression of:** #${regressionOf} (closed earlier; this occurrence is newer)`]
      : []),
    '',
    '### Error',
    '```text',
    String(errorMessage || '(no error message)').slice(0, 2000),
    '```',
    '',
    '### Reproduce',
    '```bash',
    'node scripts/ops/release/desktop-preview-onboarding-gate.mjs --out-dir /tmp/cairn-preview-gate --skip-pack',
    '```',
  ].join('\n');
}

export function reportGateFailureIssue({
  failedStage,
  errorMessage,
  channel = 'preview',
  sha = 'unknown',
  repo = DEFAULT_REPO,
  nowMs = Date.now(),
  dryRun = false,
  client = null,
}) {
  const { fingerprint } = buildGateFailureFingerprint(failedStage, errorMessage);
  const lastSeenIso = new Date(nowMs).toISOString();
  const issueClient = client ?? createGhIssueClient(repo);

  if (!dryRun) {
    issueClient.ensureLabel(
      AUTO_FAILURE_LABEL,
      AUTO_FAILURE_LABEL_COLOR,
      AUTO_FAILURE_LABEL_DESCRIPTION,
    );
  }

  const openIssues = issueClient.listOpenIssues(AUTO_FAILURE_LABEL) ?? [];
  const existing = openIssues.find((issue) => {
    const marker = parseAutoFailureMarker(issue?.body);
    return marker?.fingerprint === fingerprint;
  });

  if (existing) {
    const nextCount = parsePreviousCount(existing.body) + 1;
    const body = renderGateIssueBody({
      fingerprint,
      channel,
      sha,
      failedStage,
      errorMessage,
      count: nextCount,
      lastSeenIso,
    });
    if (!dryRun) {
      issueClient.updateIssue(existing.number, { body });
    }
    return {
      action: 'updated',
      number: existing.number,
      url: existing.url ?? null,
      fingerprint,
      count: nextCount,
      dryRun,
    };
  }

  const closedIndex = indexClosedIssues(issueClient.listClosedIssues(AUTO_FAILURE_LABEL));
  const { regressionOf = null } = decideFiling(fingerprint, nowMs, closedIndex);
  const shortStage = String(failedStage || 'onboarding').slice(0, 48);
  const shortReason = String(errorMessage || 'gate failed')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const regressionTag = regressionOf ? '[regression] ' : '';
  const title = `[auto:failure] ${regressionTag}Desktop ${channel} onboarding gate blocked (${shortStage}): ${shortReason}`;
  const body = renderGateIssueBody({
    fingerprint,
    channel,
    sha,
    failedStage,
    errorMessage,
    count: 1,
    lastSeenIso,
    regressionOf,
  });

  const created = dryRun
    ? { number: null, url: null }
    : issueClient.createIssue({ title, body, labels: [AUTO_FAILURE_LABEL] });

  return {
    action: 'created',
    number: created?.number ?? null,
    url: created?.url ?? null,
    fingerprint,
    count: 1,
    dryRun,
  };
}

export async function runDesktopPreviewOnboardingGate(options = {}) {
  const outDir = options.outDir || mkdtempSync(join(tmpdir(), 'cairn-preview-gate-'));
  mkdirSync(outDir, { recursive: true });
  const channel = options.channel || 'preview';
  const sha = options.sha || 'unknown';
  const repo = options.repo || DEFAULT_REPO;
  const skipPack = Boolean(options.skipPack);
  const dryRunIssues = Boolean(options.dryRunIssues);
  const runSoak =
    options.runSoak ??
    (async (soakOpts) => {
      const mod = await import('../verify/s212-onboarding-soak.mjs');
      return mod.runOnboardingSoak(soakOpts);
    });

  try {
    const artifacts = verifyPreviewArtifacts(options.dmgDir || '');
    const soakReport = await runSoak({ outDir, skipPack });
    const result = {
      ok: true,
      channel,
      sha,
      artifacts,
      soak: soakReport,
    };
    writeFileSync(join(outDir, 'gate-result.json'), JSON.stringify(result, null, 2));
    return result;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const report = readSoakReport(outDir);
    const failedStage =
      report?.failedStage ||
      (Array.isArray(report?.timings)
        ? report.timings.find((t) => t?.status === 'fail' || t?.ok === false)?.stage ||
          report.timings.find((t) => t?.status === 'fail' || t?.ok === false)?.id
        : null) ||
      (errorMessage.startsWith('preview_artifact_') ? 'dmg_install_integrity' : 'onboarding_soak');

    let issue = null;
    let issueError = null;
    const hasGhToken = Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || options.client);
    if (hasGhToken || dryRunIssues) {
      try {
        issue = reportGateFailureIssue({
          failedStage,
          errorMessage,
          channel,
          sha,
          repo,
          nowMs: options.nowMs,
          dryRun: dryRunIssues,
          client: options.client ?? null,
        });
      } catch (ghErr) {
        issueError = ghErr instanceof Error ? ghErr.message : String(ghErr);
      }
    }

    const result = {
      ok: false,
      channel,
      sha,
      failedStage,
      error: errorMessage,
      issue,
      issueError,
    };
    writeFileSync(join(outDir, 'gate-result.json'), JSON.stringify(result, null, 2));
    return result;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const opts = parseGateArgs(process.argv.slice(2));
  runDesktopPreviewOnboardingGate(opts)
    .then((result) => {
      if (result.ok) {
        console.log(`[preview-onboarding-gate] PASS channel=${result.channel} sha=${result.sha}`);
        process.exit(0);
      }
      console.error(
        `[preview-onboarding-gate] BLOCKED channel=${result.channel} sha=${result.sha} stage=${result.failedStage}: ${result.error}`,
      );
      if (result.issue) {
        console.error(
          `[preview-onboarding-gate] auto:failure issue ${result.issue.action} #${result.issue.number ?? 'dry-run'} (fingerprint=${result.issue.fingerprint}, count=${result.issue.count})`,
        );
      } else if (result.issueError) {
        console.error(`[preview-onboarding-gate] auto:failure issue error: ${result.issueError}`);
      }
      process.exit(1);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
