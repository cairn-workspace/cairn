#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runVerifyStackSoakSession } from './agent-soak-verify-stack.mjs';
import { DEFAULT_REPO, syncSoakFailureIssues } from './self-use-failure-intake.mjs';
import { appendSoakHistory, DEFAULT_SOAK_HISTORY } from './self-use-soak-section.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_FEATURE_MAP_PATH = join(
  REPO_ROOT,
  '.agents/skills/verify-cairn/feature-map.json',
);
export const DEFAULT_TAURI_IDLE_RSS_LIMIT_MB = 120;
export const DEFAULT_MEMORY_GROWTH_RATIO_LIMIT = 1.5;
export const DEFAULT_DURATION_MS = 8 * 3_600_000;
export const FAULT_KINDS = Object.freeze([
  'rate_limit_429',
  'runner_offline',
  'network_drop',
  'server_restart',
  'deploy_mid_task',
]);

/** Deterministic seeded PRNG (SplitMix32-mixed xorshift32) for reproducible soak walks. */
export function createSeededRng(seed = Date.now() & 0x7fffffff) {
  let state = seed >>> 0 || 1;
  state = Math.imul(state ^ (state >>> 16), 0x85ebca6b) >>> 0;
  state = Math.imul(state ^ (state >>> 13), 0xc2b2ae35) >>> 0;
  state = (state ^ (state >>> 16)) >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
  const int = (maxExclusive) => Math.floor(next() * maxExclusive);
  const pick = (items) => items[int(items.length)];
  return { seed: seed >>> 0, next, int, pick };
}

/** Load the s167 code-generated feature map into a walkable state-machine model. */
export function loadFeatureMapModel(path = DEFAULT_FEATURE_MAP_PATH) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const rawFeatures = Array.isArray(raw.features) ? raw.features : [];
  const features = rawFeatures.map((f) => ({
    id: f.id,
    name: f.name ?? f.id,
    category: f.category ?? 'general',
    webRoutes: Array.isArray(f.routes?.web) ? f.routes.web : [],
    apiRoutes: Array.isArray(f.routes?.api) ? f.routes.api : [],
    reach: Array.isArray(f.reach) ? f.reach : [],
    fakeDeps: Array.isArray(f.fakeDeps) ? f.fakeDeps : [],
    covered: Boolean(f.covered),
  }));
  return {
    schemaVersion: raw.schemaVersion ?? 1,
    total: features.length,
    features,
  };
}

const FUZZ_KINDS = ['unicode_cjk_emoji', 'long_text', 'attachment_burst', 'rapid_concurrent'];

/** Generate deterministic valid-but-adversarial fuzz payloads. */
export function generateFuzzPayload(rng) {
  const kind = rng.pick(FUZZ_KINDS);
  switch (kind) {
    case 'unicode_cjk_emoji':
      return {
        kind,
        text: `测试任务 🚀\u200d💻 边界字符 <>&"' \\n\t ${rng.int(100_000)}`,
        attachments: [],
        concurrency: 1,
      };
    case 'long_text': {
      const repeat = 128 + rng.int(256);
      return {
        kind,
        text: 'lorem-中文-0123456789 '.repeat(repeat).slice(0, 4096),
        attachments: [],
        concurrency: 1,
      };
    }
    case 'attachment_burst':
      return {
        kind,
        text: `Attachment burst #${rng.int(10_000)}`,
        attachments: Array.from({ length: 3 }, (_, idx) => ({
          name: `fuzz-${idx}-${rng.int(999)}.txt`,
          mimeType: 'text/plain',
          sizeBytes: 512 + rng.int(4096),
        })),
        concurrency: 1,
      };
    default:
      return {
        kind: 'rapid_concurrent',
        text: `Concurrent task burst #${rng.int(10_000)}`,
        attachments: [],
        concurrency: 3 + rng.int(3),
      };
  }
}

/** Evaluate all 7 s168 soak invariants and attach minimal repro commands to every finding. */
export function checkSoakInvariants({
  blankScreens = [],
  unhandledErrors = [],
  stuckTasks = [],
  splitPaneAnomalies = [],
  messageAnomalies = [],
  orphanProcesses = [],
  tauriIdleRssSamplesMb = [],
  serverRssSamplesMb = [],
  serverHeapSamplesMb = [],
  featureFailures = [],
  seed = 1,
  tauriIdleRssLimitMb = DEFAULT_TAURI_IDLE_RSS_LIMIT_MB,
  memoryGrowthRatioLimit = DEFAULT_MEMORY_GROWTH_RATIO_LIMIT,
}) {
  const findings = [];
  const repro = (step) =>
    `node scripts/ops/agent-soak-fuzz.mjs --verify-stack --seed ${seed} --max-steps ${Math.max(1, step ?? 1)}`;

  for (const b of blankScreens) {
    findings.push({
      invariant: 'blank_screen',
      step: b.step,
      detail: `Blank screen on route ${b.route}`,
      reproCommand: repro(b.step),
    });
  }
  for (const e of unhandledErrors) {
    findings.push({
      invariant: e.source === 'crash' ? 'server_crash' : 'unhandled_error',
      step: e.step,
      detail: `${e.source}: ${e.message}`,
      reproCommand: repro(e.step),
    });
  }
  for (const t of stuckTasks) {
    if (!t.reason) {
      findings.push({
        invariant: 'stuck_task_no_reason',
        step: t.step,
        detail: `Task ${t.taskId} stuck for ${t.waitMs}ms without visible reason`,
        reproCommand: repro(t.step),
      });
    }
  }
  for (const s of splitPaneAnomalies) {
    findings.push({
      invariant: 'split_pane_anomaly',
      step: s.step,
      detail: `Split pane anomaly on ${s.route ?? 'unknown'}: ${s.detail ?? 'layout broken'}`,
      reproCommand: repro(s.step),
    });
  }
  for (const m of messageAnomalies) {
    findings.push({
      invariant: 'lost_or_duplicated_message',
      step: m.step,
      detail: `${m.kind} message (${m.clientMessageId ?? 'unknown'})`,
      reproCommand: repro(m.step),
    });
  }
  for (const o of orphanProcesses) {
    findings.push({
      invariant: 'orphan_process',
      step: o.step ?? 1,
      detail: `Orphan process pid=${o.pid} (${o.source ?? 'ps'}): ${o.command ?? 'unknown'}`,
      reproCommand: repro(o.step ?? 1),
    });
  }
  const maxRss = tauriIdleRssSamplesMb.length > 0 ? Math.max(...tauriIdleRssSamplesMb) : null;
  if (maxRss !== null && maxRss >= tauriIdleRssLimitMb) {
    findings.push({
      invariant: 'tauri_idle_rss_exceeded',
      step: tauriIdleRssSamplesMb.length,
      detail: `Tauri idle RSS ${maxRss.toFixed(1)} MB >= ${tauriIdleRssLimitMb} MB limit`,
      reproCommand: repro(tauriIdleRssSamplesMb.length),
    });
  }
  if (serverRssSamplesMb.length >= 2) {
    const startIdx = serverRssSamplesMb.length >= 4 ? 1 : 0;
    const baseline = Math.max(1, serverRssSamplesMb[startIdx]);
    const ending = serverRssSamplesMb.at(-1);
    if (ending / baseline > memoryGrowthRatioLimit) {
      findings.push({
        invariant: 'memory_growth_unbounded',
        step: serverRssSamplesMb.length,
        detail: `Server RSS grew from ${baseline.toFixed(1)} MB to ${ending.toFixed(1)} MB (${(ending / baseline).toFixed(2)}x > ${memoryGrowthRatioLimit}x)`,
        reproCommand: repro(serverRssSamplesMb.length),
      });
    }
  }
  if (serverHeapSamplesMb.length >= 2) {
    const baseline = Math.max(1, serverHeapSamplesMb[0]);
    const ending = serverHeapSamplesMb.at(-1);
    if (ending / baseline > memoryGrowthRatioLimit) {
      findings.push({
        invariant: 'memory_growth_unbounded',
        step: serverHeapSamplesMb.length,
        detail: `Server heap grew from ${baseline.toFixed(1)} MB to ${ending.toFixed(1)} MB (${(ending / baseline).toFixed(2)}x > ${memoryGrowthRatioLimit}x)`,
        reproCommand: repro(serverHeapSamplesMb.length),
      });
    }
  }
  for (const f of featureFailures) {
    findings.push({
      invariant: 'feature_map_check_failed',
      step: f.step,
      detail: `Feature ${f.featureId} failed: ${f.detail}`,
      reproCommand: repro(f.step),
    });
  }
  return findings;
}

/** Default HTTP step executor against a verify-stack URL (read-only/safe endpoints + health). */
async function defaultHttpExecuteStep({ targetUrl, authToken, feature, fault }) {
  const headers = authToken ? { authorization: `Bearer ${authToken}` } : {};
  const probeUrl = `${targetUrl.replace(/\/$/, '')}/api/server/version`;
  const start = Date.now();
  try {
    const res = await fetch(probeUrl, { headers, signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    const heapMb = process.memoryUsage().heapUsed / (1024 * 1024);
    if (res.status >= 500) {
      return {
        ok: false,
        blankScreen: false,
        unhandledError: { source: 'server', message: `HTTP ${res.status} on ${probeUrl}` },
        stuckTask: null,
        messageAnomaly: null,
        tauriIdleRssMb: null,
        serverHeapMb: heapMb,
        detail: `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      blankScreen: text.trim().length === 0,
      unhandledError: null,
      stuckTask: null,
      messageAnomaly: null,
      tauriIdleRssMb: null,
      serverHeapMb: heapMb,
      latencyMs: Date.now() - start,
      featureId: feature.id,
      fault,
    };
  } catch (err) {
    return {
      ok: fault === 'network_drop' || fault === 'server_restart',
      blankScreen: false,
      unhandledError:
        fault === 'network_drop' || fault === 'server_restart'
          ? null
          : { source: 'network', message: err?.message ?? String(err) },
      stuckTask: null,
      messageAnomaly: null,
      tauriIdleRssMb: null,
      serverHeapMb: process.memoryUsage().heapUsed / (1024 * 1024),
      detail: err?.message ?? String(err),
    };
  }
}

/** Run a model-based random soak & fuzz session across the s167 feature map. */
export async function runSoakSession({
  featureMapPath = DEFAULT_FEATURE_MAP_PATH,
  resultsPath = DEFAULT_SOAK_HISTORY,
  seed = Date.now() & 0x7fffffff,
  durationMs = DEFAULT_DURATION_MS,
  maxSteps = Number.POSITIVE_INFINITY,
  faultEverySteps = 25,
  targetUrl = process.env.CAIRN_VERIFY_URL ?? null,
  webUrl = process.env.CAIRN_VERIFY_WEB_URL ?? null,
  homeDir = process.env.CAIRN_VERIFY_HOME_DIR ?? null,
  serverPid = null,
  verifyStack = false,
  repoRoot = REPO_ROOT,
  artifactDir = null,
  authToken = process.env.CAIRN_VERIFY_TOKEN ?? null,
  runners = ['tw-dev-linux', 'macmini-tauri', 'temp-home-client'],
  executeStep = null,
  recordHistory = true,
  syncIssues = false,
  dryRun = false,
  repo = DEFAULT_REPO,
  issueClient = null,
} = {}) {
  if ((verifyStack || (targetUrl && webUrl)) && !executeStep) {
    const liveReport = await runVerifyStackSoakSession({
      repoRoot,
      targetUrl,
      webUrl,
      homeDir,
      serverPid,
      artifactDir,
      runSoakSessionFn: runSoakSession,
      soakOptions: {
        featureMapPath,
        resultsPath,
        seed,
        durationMs,
        maxSteps,
        faultEverySteps,
        authToken,
        runners,
        recordHistory: false,
      },
    });
    if (syncIssues) {
      liveReport.issueSync = syncSoakFailureIssues({
        report: liveReport,
        repo,
        dryRun,
        client: issueClient,
      });
    }
    if (recordHistory) {
      appendSoakHistory(liveReport, resultsPath);
    }
    return liveReport;
  }

  const model = loadFeatureMapModel(featureMapPath);
  const rng = createSeededRng(seed);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  const blankScreens = [];
  const unhandledErrors = [];
  const stuckTasks = [];
  const splitPaneAnomalies = [];
  const messageAnomalies = [];
  const orphanProcesses = [];
  const tauriIdleRssSamplesMb = [];
  const serverRssSamplesMb = [];
  const serverHeapSamplesMb = [];
  const featureFailures = [];
  const coveredFeatures = new Set();
  const faultsInjected = [];

  const deck = [...model.features];
  const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = rng.int(i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  };
  shuffle(deck);
  let deckIdx = 0;

  let step = 0;
  let faultIdx = 0;
  while (step < maxSteps && Date.now() - startedAtMs < durationMs) {
    step += 1;
    if (deckIdx >= deck.length) {
      shuffle(deck);
      deckIdx = 0;
    }
    const feature = deck[deckIdx++];
    const fuzz = generateFuzzPayload(rng);
    const runner = runners[(step - 1) % runners.length];
    const fault =
      faultEverySteps > 0 && step % faultEverySteps === 0
        ? FAULT_KINDS[faultIdx++ % FAULT_KINDS.length]
        : null;
    if (fault) faultsInjected.push({ step, kind: fault, runner });

    const outcome = executeStep
      ? await executeStep({ step, feature, fuzz, fault, runner, targetUrl, authToken })
      : targetUrl
        ? await defaultHttpExecuteStep({ targetUrl, authToken, feature, fault })
        : {
            ok: true,
            blankScreen: false,
            unhandledError: null,
            stuckTask: null,
            splitPaneAnomaly: null,
            messageAnomaly: null,
            tauriIdleRssMb: 92.0,
            serverRssMb: null,
            serverHeapMb: process.memoryUsage().heapUsed / (1024 * 1024),
          };

    coveredFeatures.add(feature.id);
    if (outcome.blankScreen) {
      blankScreens.push({ step, route: feature.webRoutes[0] ?? feature.id });
    }
    if (outcome.unhandledError) {
      unhandledErrors.push({ step, ...outcome.unhandledError });
    }
    if (outcome.stuckTask) {
      stuckTasks.push({ step, ...outcome.stuckTask });
    }
    if (outcome.splitPaneAnomaly) {
      splitPaneAnomalies.push({ step, ...outcome.splitPaneAnomaly });
    }
    if (outcome.messageAnomaly) {
      messageAnomalies.push({ step, ...outcome.messageAnomaly });
    }
    if (Array.isArray(outcome.orphanProcesses)) {
      for (const o of outcome.orphanProcesses) orphanProcesses.push({ step, ...o });
    }
    if (typeof outcome.tauriIdleRssMb === 'number') {
      tauriIdleRssSamplesMb.push(outcome.tauriIdleRssMb);
    }
    if (typeof outcome.serverRssMb === 'number') {
      serverRssSamplesMb.push(outcome.serverRssMb);
    }
    if (typeof outcome.serverHeapMb === 'number' && serverRssSamplesMb.length === 0) {
      serverHeapSamplesMb.push(outcome.serverHeapMb);
    }
    if (!outcome.ok) {
      featureFailures.push({
        step,
        featureId: feature.id,
        detail: outcome.detail ?? 'step failed',
      });
    }
  }

  const findings = checkSoakInvariants({
    blankScreens,
    unhandledErrors,
    stuckTasks,
    splitPaneAnomalies,
    messageAnomalies,
    orphanProcesses,
    tauriIdleRssSamplesMb,
    serverRssSamplesMb,
    serverHeapSamplesMb,
    featureFailures,
    seed: rng.seed,
  });

  const finishedAtMs = Date.now();
  const report = {
    schema: 'agent-soak-run/1',
    mode: executeStep ? 'custom' : targetUrl ? 'http-probe' : 'synthetic',
    startedAt,
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: finishedAtMs - startedAtMs,
    seed: rng.seed,
    runners,
    stepsCompleted: step,
    featuresCovered: coveredFeatures.size,
    featuresTotal: model.total,
    faultsInjected: faultsInjected.length,
    faultKindsCovered: [...new Set(faultsInjected.map((f) => f.kind))],
    maxTauriIdleRssMb: tauriIdleRssSamplesMb.length > 0 ? Math.max(...tauriIdleRssSamplesMb) : null,
    maxServerRssMb: serverRssSamplesMb.length > 0 ? Math.max(...serverRssSamplesMb) : null,
    orphanCount: orphanProcesses.length,
    verdict: findings.length === 0 ? 'pass' : 'fail',
    findings,
  };

  if (syncIssues) {
    report.issueSync = syncSoakFailureIssues({
      report,
      repo,
      dryRun,
      client: issueClient,
    });
  }

  if (recordHistory) {
    appendSoakHistory(report, resultsPath);
  }
  return report;
}

function parseCli(argv) {
  const opts = {
    seed: Date.now() & 0x7fffffff,
    durationMs: 25 * 60_000,
    maxSteps: 50,
    faultEverySteps: 10,
    resultsPath: DEFAULT_SOAK_HISTORY,
    targetUrl: process.env.CAIRN_VERIFY_URL ?? null,
    webUrl: process.env.CAIRN_VERIFY_WEB_URL ?? null,
    homeDir: process.env.CAIRN_VERIFY_HOME_DIR ?? null,
    serverPid: null,
    verifyStack: true,
    artifactDir: null,
    syncIssues: false,
    dryRun: false,
    repo: DEFAULT_REPO,
    recordHistory: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--smoke') {
      opts.durationMs = 5 * 60_000;
      opts.maxSteps = 15;
      opts.faultEverySteps = 3;
      opts.verifyStack = true;
    } else if (flag === '--verify-stack') {
      opts.verifyStack = true;
    } else if (flag === '--no-record') {
      opts.recordHistory = false;
    } else if (flag === '--sync-issues') {
      opts.syncIssues = true;
    } else if (flag === '--dry-run') {
      opts.dryRun = true;
    } else if (flag === '--json') {
      opts.json = true;
    } else if (flag === '--hours') {
      opts.durationMs = Number(argv[++i]) * 3_600_000;
    } else if (flag === '--duration-ms') {
      opts.durationMs = Number(argv[++i]);
    } else if (flag === '--max-steps') {
      opts.maxSteps = Number(argv[++i]);
    } else if (flag === '--fault-every') {
      opts.faultEverySteps = Number(argv[++i]);
    } else if (flag === '--seed') {
      opts.seed = Number(argv[++i]);
    } else if (flag === '--results') {
      opts.resultsPath = argv[++i];
    } else if (flag === '--target-url') {
      opts.targetUrl = argv[++i];
    } else if (flag === '--web-url') {
      opts.webUrl = argv[++i];
    } else if (flag === '--home-dir') {
      opts.homeDir = argv[++i];
    } else if (flag === '--server-pid') {
      opts.serverPid = Number.parseInt(argv[++i], 10);
    } else if (flag === '--artifact-dir') {
      opts.artifactDir = argv[++i];
    } else if (flag === '--repo') {
      opts.repo = argv[++i];
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return opts;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const opts = parseCli(process.argv.slice(2));
  runSoakSession(opts)
    .then((report) => {
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `agent-soak ${report.verdict.toUpperCase()} steps=${report.stepsCompleted} features=${report.featuresCovered}/${report.featuresTotal} faults=${report.faultsInjected} findings=${report.findings.length} seed=${report.seed}`,
        );
      }
      process.exit(report.verdict === 'pass' ? 0 : 1);
    })
    .catch((err) => {
      console.error(err?.stack ?? String(err));
      process.exit(1);
    });
}
