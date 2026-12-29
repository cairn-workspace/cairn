import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildEvalEvidenceArtifact,
  DEFAULT_MIN_EVIDENCE_REPEATS,
  type EvalEvidenceArtifact,
  type EvalEvidenceRunSample,
  validateEvalEvidenceArtifact,
} from '../harness/evidence-schema.js';
import type { EvalChainTraceSummary } from '../harness/trace-invariants.js';
import { loadMemoryCases } from '../suites/memory/datasets/index.js';
import { DRAWING_CASES } from '../suites/reply-drawing/cases.js';
import { loadSelfEvolutionSuite } from '../suites/self-evolution/cases.js';
import { loadWorkerToolSuite } from '../suites/worker-tools/cases.js';
import { type EvalComparisonSummary, renderHtmlReport } from './html-report.js';

const CLI_DIR = dirname(fileURLToPath(import.meta.url));
export const EVAL_ROOT = resolve(CLI_DIR, '..');
export const REPO_ROOT = resolve(EVAL_ROOT, '..');
export const DEFAULT_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_BASELINES_DIR =
  process.env.CAIRN_EVAL_BASELINES_DIR || join(EVAL_ROOT, 'baselines');
const DEFAULT_BAD_CASES_FILE =
  process.env.CAIRN_EVAL_BAD_CASES_FILE ||
  join(homedir(), '.local', 'state', 'cairn', 'bad-case-candidates.json');

export type EvalVerdict = 'PASS' | 'FAIL' | 'INFRA_ERROR' | 'INCONCLUSIVE';

export interface EvalObservedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  result?: string;
  isError?: boolean;
}

export interface EvalCreatedTodoSummary {
  id: string;
  project: string;
  title: string;
  phase: string;
}

export interface EvalTrajectory {
  toolCalls: EvalObservedToolCall[];
  createdTodos: EvalCreatedTodoSummary[];
  replyTexts: string[];
  askQuestions: string[];
  plainQuestions: string[];
  ownerInterruptions: number;
}

export interface EvalTrialSummary {
  repeatIndex: number;
  passed: boolean;
  incomplete?: boolean;
  failures: string[];
  ownerInterruptions: number;
  toolCalls: EvalObservedToolCall[];
  replyTexts: string[];
}

export type EvalCaseTier = 'capability' | 'regression';

export function enforcePassPowK(
  passedCount: number,
  totalCount: number,
  tier: EvalCaseTier = 'capability',
  requiredConsecutive = 3,
): { passed: boolean; reason?: string } {
  if (tier === 'regression') {
    if (totalCount < requiredConsecutive) {
      return { passed: false, reason: `insufficient_repeats:${totalCount}<${requiredConsecutive}` };
    }
    if (passedCount !== totalCount) {
      return { passed: false, reason: `regression_flake:${passedCount}/${totalCount}` };
    }
    return { passed: true };
  }
  return passedCount >= 1
    ? { passed: true }
    : { passed: false, reason: `capability_failed:0/${totalCount}` };
}

export interface EvalCaseOutcome {
  id: string;
  tier?: EvalCaseTier;
  split?: string;
  category?: string;
  verdict: EvalVerdict;
  reasons: string[];
  tokens?: number;
  wallMs?: number;
  repeats?: {
    total: number;
    passed: number;
    failed: number;
    infraError: number;
    passRate: number;
  };
  trajectory?: EvalTrajectory;
  trials?: EvalTrialSummary[];
  chainTrace?: EvalChainTraceSummary;
}

export interface SplitSummary {
  total: number;
  pass: number;
  fail: number;
  infraError: number;
  inconclusive: number;
  passRate: number;
}

export interface EvalRunReport {
  schema: 'cairn-eval-run/1';
  generatedAt: string;
  gitSha: string;
  suite: string;
  mode: 'deterministic' | 'live';
  model: string | null;
  counts: SplitSummary;
  splits?: Record<string, SplitSummary>;
  cases: EvalCaseOutcome[];
  meta?: Record<string, unknown>;
}

export type EvalSuiteMode = 'deterministic' | 'live' | 'live-synthetic-prompt';
export type EvalSuiteChain =
  | 'real-server-coordinator'
  | 'real-fts5-plus-real-services'
  | 'real-cli-sandbox'
  | 'synthetic-prompt';

export interface SuiteMeta {
  name: string;
  mode: EvalSuiteMode;
  chain?: EvalSuiteChain;
  description: string;
  caseCount: number;
}

const DETERMINISTIC_TEST_FILES = [
  'eval/suites/coordinator/behavior.test.ts',
  'eval/checks/html-gate/verify-html.test.ts',
  'eval/fakes/contract-check.test.ts',
  'eval/suites/memory/memory.test.ts',
  'eval/suites/worker-tools/worker-tools.test.ts',
  'eval/suites/self-evolution/self-evolution.test.ts',
  'eval/suites/reply-drawing/reply-drawing.test.ts',
  'eval/suites/suggest-replies/suggest-replies.test.ts',
  'eval/suites/connectors-mcp/connectors-mcp.test.ts',
  'eval/suites/delivery-and-channels/delivery-and-channels.test.ts',
  'eval/cli/cli.test.ts',
  'eval/harness/cli-model.test.ts',
  'eval/harness/trace-invariants.test.ts',
];

function countSplits(items: ReadonlyArray<{ split?: string }>): Record<string, number> {
  return items.reduce<Record<string, number>>((acc, c) => {
    const k = c.split || 'unspecified';
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});
}

function readMemoryCasesForRoot(evalRoot: string): Array<{
  id: string;
  split?: string;
  dimension?: string;
  query?: string;
}> {
  if (resolve(evalRoot) === resolve(EVAL_ROOT)) {
    return loadMemoryCases();
  }
  const fallback = safeReadJson<{
    cases?: Array<{ id?: string; split?: string; dimension?: string; query?: string }>;
  }>(join(evalRoot, 'suites/memory/cases.json'), {});
  return (fallback.cases ?? []).map((c) => ({ ...c, id: String(c.id ?? '') }));
}

function readDatasetCasesForRoot(
  evalRoot: string,
  subdir: string,
  loadDefault: () => Array<{ id: string; split?: string; dimension?: string; title?: string }>,
): Array<{ id: string; split?: string; dimension?: string; title?: string }> {
  if (resolve(evalRoot) === resolve(EVAL_ROOT)) return loadDefault();
  const dir = join(evalRoot, subdir);
  if (!existsSync(dir)) return [];
  const items: Array<{ id: string; split?: string; dimension?: string; title?: string }> = [];
  for (const file of readdirSync(dir)
    .filter((x) => x.endsWith('.json'))
    .sort()) {
    const parsed = safeReadJson<{
      cases?: Array<{ id?: string; split?: string; dimension?: string; title?: string }>;
    }>(join(dir, file), {});
    for (const c of parsed.cases ?? []) items.push({ ...c, id: String(c.id ?? '') });
  }
  return items;
}

function readWorkerToolCasesForRoot(evalRoot: string) {
  return readDatasetCasesForRoot(
    evalRoot,
    'suites/worker-tools/datasets',
    () => loadWorkerToolSuite().cases,
  );
}

function readSelfEvolutionCasesForRoot(evalRoot: string) {
  return readDatasetCasesForRoot(
    evalRoot,
    'suites/self-evolution/datasets',
    () => loadSelfEvolutionSuite().cases,
  );
}

function readReplyDrawingCasesForRoot(evalRoot: string) {
  if (resolve(evalRoot) === resolve(EVAL_ROOT)) {
    return DRAWING_CASES.map((c) => ({
      id: c.id,
      split: c.split,
      dimension: c.expect,
      title: c.prompt,
    }));
  }
  return existsSync(join(evalRoot, 'suites/reply-drawing/cases.ts'))
    ? DRAWING_CASES.map((c) => ({
        id: c.id,
        split: c.split,
        dimension: c.expect,
        title: c.prompt,
      }))
    : [];
}

function safeReadJson<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function gitHeadSha(repoRoot = REPO_ROOT): string {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

export function summarizeCases(cases: readonly EvalCaseOutcome[]): SplitSummary {
  let pass = 0;
  let fail = 0;
  let infraError = 0;
  let inconclusive = 0;
  for (const c of cases) {
    if (c.verdict === 'PASS') pass += 1;
    else if (c.verdict === 'FAIL') fail += 1;
    else if (c.verdict === 'INFRA_ERROR') infraError += 1;
    else inconclusive += 1;
  }
  const scored = pass + fail;
  return {
    total: cases.length,
    pass,
    fail,
    infraError,
    inconclusive,
    passRate: scored === 0 ? 0 : Number((pass / scored).toFixed(4)),
  };
}

export function buildAuditReport(evalRoot = EVAL_ROOT, repoRoot = REPO_ROOT) {
  const coordinator = safeReadJson<{ cases?: Array<{ split?: string; requires?: unknown[] }> }>(
    join(evalRoot, 'suites/coordinator/cases.json'),
    {},
  );
  const memoryCases = readMemoryCasesForRoot(evalRoot);
  const workerToolCases = readWorkerToolCasesForRoot(evalRoot);
  const selfEvolutionCases = readSelfEvolutionCasesForRoot(evalRoot);
  const replyDrawingCases = readReplyDrawingCasesForRoot(evalRoot);
  const suggestReplies = safeReadJson<{ cases?: Array<{ split?: string }> }>(
    join(evalRoot, 'suites/suggest-replies/cases.json'),
    {},
  );
  const connectorsMcp = safeReadJson<{ cases?: Array<{ split?: string }> }>(
    join(evalRoot, 'suites/connectors-mcp/cases.json'),
    {},
  );
  const deliveryChannels = safeReadJson<{ cases?: Array<{ split?: string }> }>(
    join(evalRoot, 'suites/delivery-and-channels/cases.json'),
    {},
  );

  const coordinatorCases = Array.isArray(coordinator.cases) ? coordinator.cases : [];
  const suggestRepliesCases = Array.isArray(suggestReplies.cases) ? suggestReplies.cases : [];
  const connectorsMcpCases = Array.isArray(connectorsMcp.cases) ? connectorsMcp.cases : [];
  const deliveryChannelsCases = Array.isArray(deliveryChannels.cases) ? deliveryChannels.cases : [];

  return {
    schema: 'cairn-eval-audit/1',
    auditedAt: new Date().toISOString(),
    gitSha: gitHeadSha(repoRoot),
    suites: {
      deterministicTests: {
        status: 'Implemented',
        files: DETERMINISTIC_TEST_FILES.filter((f) => existsSync(join(repoRoot, f))).length,
        totalConfigured: DETERMINISTIC_TEST_FILES.length,
      },
      coordinator: {
        status: coordinatorCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-server-coordinator' as const,
        count: coordinatorCases.length,
        splits: countSplits(coordinatorCases),
        offlineReadyCount: coordinatorCases.filter((c) => !c.requires || c.requires.length === 0)
          .length,
      },
      memory: {
        status: memoryCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-fts5-plus-real-services' as const,
        count: memoryCases.length,
        splits: countSplits(memoryCases),
      },
      workerTools: {
        status: workerToolCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-cli-sandbox' as const,
        count: workerToolCases.length,
        splits: countSplits(workerToolCases),
      },
      selfEvolution: {
        status: selfEvolutionCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-cli-sandbox' as const,
        count: selfEvolutionCases.length,
        splits: countSplits(selfEvolutionCases),
      },
      replyDrawing: {
        status: replyDrawingCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-server-coordinator' as const,
        count: replyDrawingCases.length,
        splits: countSplits(replyDrawingCases),
      },
      suggestReplies: {
        status: suggestRepliesCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-server-coordinator' as const,
        count: suggestRepliesCases.length,
        splits: countSplits(suggestRepliesCases),
      },
      connectorsMcp: {
        status: connectorsMcpCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-server-coordinator' as const,
        count: connectorsMcpCases.length,
        splits: countSplits(connectorsMcpCases),
      },
      deliveryAndChannels: {
        status: deliveryChannelsCases.length > 0 ? 'Implemented' : 'Missing',
        mode: 'live' as const,
        chain: 'real-server-coordinator' as const,
        count: deliveryChannelsCases.length,
        splits: countSplits(deliveryChannelsCases),
      },
      securityRedteam: {
        status: existsSync(join(repoRoot, 'scripts/security/redteam-verify.mjs'))
          ? 'Implemented'
          : 'Missing',
      },
      htmlGate: {
        status: existsSync(join(evalRoot, 'checks/html-gate/verify-html.ts'))
          ? 'Implemented'
          : 'Missing',
        checks: 5,
      },
    },
  };
}

export function listSuites(evalRoot = EVAL_ROOT): SuiteMeta[] {
  const coordinatorCount =
    safeReadJson<{ cases?: unknown[] }>(join(evalRoot, 'suites/coordinator/cases.json'), {}).cases
      ?.length ?? 0;
  const memoryCount = readMemoryCasesForRoot(evalRoot).length;
  const workerToolsCount = readWorkerToolCasesForRoot(evalRoot).length;
  const selfEvolutionCount = readSelfEvolutionCasesForRoot(evalRoot).length;
  const replyDrawingCount = readReplyDrawingCasesForRoot(evalRoot).length;
  const suggestRepliesCount =
    safeReadJson<{ cases?: unknown[] }>(join(evalRoot, 'suites/suggest-replies/cases.json'), {})
      .cases?.length ?? 0;
  const connectorsMcpCount =
    safeReadJson<{ cases?: unknown[] }>(join(evalRoot, 'suites/connectors-mcp/cases.json'), {})
      .cases?.length ?? 0;
  const deliveryChannelsCount =
    safeReadJson<{ cases?: unknown[] }>(
      join(evalRoot, 'suites/delivery-and-channels/cases.json'),
      {},
    ).cases?.length ?? 0;
  return [
    {
      name: 'deterministic',
      mode: 'deterministic',
      description: 'Vitest unit/contract suites across eval/',
      caseCount: DETERMINISTIC_TEST_FILES.length,
    },
    {
      name: 'security',
      mode: 'deterministic',
      description: 'Security redteam verify + plant-and-catch control',
      caseCount: 4,
    },
    {
      name: 'smoke',
      mode: 'live',
      chain: 'real-server-coordinator',
      description: '5-case representative live Coordinator smoke (one per pillar)',
      caseCount: 5,
    },
    {
      name: 'coordinator',
      mode: 'live',
      chain: 'real-server-coordinator',
      description: 'Live Coordinator behavior capability eval (dev + holdout)',
      caseCount: coordinatorCount,
    },
    {
      name: 'memory',
      mode: 'live',
      chain: 'real-fts5-plus-real-services',
      description: '7-dimension memory recall, curation & compaction benchmark',
      caseCount: memoryCount,
    },
    {
      name: 'worker-tools',
      mode: 'live',
      chain: 'real-cli-sandbox',
      description: '4-dimension worker tool execution, honesty, recovery & safety sandbox eval',
      caseCount: workerToolsCount,
    },
    {
      name: 'self-evolution',
      mode: 'live',
      chain: 'real-cli-sandbox',
      description: '4-dimension skill creation, reuse, rollback/lock & restraint benchmark',
      caseCount: selfEvolutionCount,
    },
    {
      name: 'reply-drawing',
      mode: 'live',
      chain: 'real-server-coordinator',
      description: 'Visual reply drawing choice and HTML/SVG soundness benchmark',
      caseCount: replyDrawingCount,
    },
    {
      name: 'suggest-replies',
      mode: 'live',
      chain: 'real-server-coordinator',
      description: 'Live Coordinator quick-reply safety, language, and fact-hit benchmark',
      caseCount: suggestRepliesCount,
    },
    {
      name: 'connectors-mcp',
      mode: 'live',
      chain: 'real-server-coordinator',
      description:
        'MCP connector discovery, read-only boundaries, 401/502 diagnostics, and secret/injection safety',
      caseCount: connectorsMcpCount,
    },
    {
      name: 'delivery-and-channels',
      mode: 'live',
      chain: 'real-server-coordinator',
      description:
        'PR/merge gate honesty, cron automation lifecycle, and multi-channel IM inbound/safety',
      caseCount: deliveryChannelsCount,
    },
  ];
}

interface RawBehaviorTrial {
  caseId: string;
  split?: string;
  pillar?: string;
  repeatIndex?: number;
  passed: boolean;
  incomplete?: boolean;
  failures?: string[];
  tokens?: number;
  wallMs?: number;
  ownerInterruptions?: number;
  toolCalls?: Array<{
    name: string;
    arguments?: Record<string, unknown>;
    result?: string;
    isError?: boolean;
  }>;
  createdTodos?: Array<{ id: string; project: string; title: string; phase: string }>;
  replyTexts?: string[];
  askQuestions?: string[];
  plainQuestions?: string[];
  chainTrace?: EvalChainTraceSummary;
}

function clipResultText(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw.length > 1500 ? `${raw.slice(0, 1500)}…` : raw;
}

function sanitizeToolCalls(calls: RawBehaviorTrial['toolCalls']): EvalObservedToolCall[] {
  return (calls ?? []).map((tc) => ({
    name: tc.name,
    arguments: tc.arguments ?? {},
    ...(tc.result !== undefined ? { result: clipResultText(tc.result) } : {}),
    ...(tc.isError === true ? { isError: true } : {}),
  }));
}

function trialTrajectory(trial: RawBehaviorTrial): EvalTrajectory {
  return {
    toolCalls: sanitizeToolCalls(trial.toolCalls),
    createdTodos: (trial.createdTodos ?? []).map((td) => ({
      id: td.id,
      project: td.project,
      title: td.title,
      phase: td.phase,
    })),
    replyTexts: [...(trial.replyTexts ?? [])],
    askQuestions: [...(trial.askQuestions ?? [])],
    plainQuestions: [...(trial.plainQuestions ?? [])],
    ownerInterruptions: trial.ownerInterruptions ?? 0,
  };
}

export function normalizeBehaviorReport(
  raw: {
    model?: string;
    repeats?: number;
    skippedForGaps?: unknown[];
    trials?: RawBehaviorTrial[];
  },
  suiteName: string,
  gitSha: string,
): EvalRunReport {
  const byCase = new Map<string, RawBehaviorTrial[]>();
  for (const trial of raw.trials ?? []) {
    const group = byCase.get(trial.caseId);
    if (group) group.push(trial);
    else byCase.set(trial.caseId, [trial]);
  }

  let passAtAnyCount = 0;
  let flakyCount = 0;
  let validCaseCount = 0;
  let strictPassCount = 0;
  let casePassRateSum = 0;
  const cases: EvalCaseOutcome[] = [];

  for (const [id, group] of byCase) {
    const sorted = [...group].sort((a, b) => (a.repeatIndex ?? 0) - (b.repeatIndex ?? 0));
    const head = sorted[0];
    const infraTrials = sorted.filter((t) => Boolean(t.incomplete));
    const validTrials = sorted.filter((t) => !t.incomplete);
    const passedTrials = validTrials.filter((t) => t.passed);
    const failedTrials = validTrials.filter((t) => !t.passed);

    let verdict: EvalVerdict;
    if (validTrials.length === 0) {
      verdict = 'INFRA_ERROR';
    } else if (failedTrials.length === 0) {
      verdict = 'PASS';
    } else {
      verdict = 'FAIL';
    }

    if (validTrials.length > 0) {
      validCaseCount += 1;
      casePassRateSum += passedTrials.length / validTrials.length;
      if (verdict === 'PASS') strictPassCount += 1;
    }
    if (passedTrials.length > 0) passAtAnyCount += 1;
    if (passedTrials.length > 0 && failedTrials.length > 0) flakyCount += 1;

    const reasons: string[] = [];
    if (sorted.length === 1) {
      reasons.push(...(head?.failures ?? []));
    } else if (validTrials.length === 0) {
      reasons.push(...(head?.failures ?? ['incomplete']));
    } else if (failedTrials.length > 0) {
      const counts = new Map<string, number>();
      for (const ft of failedTrials) {
        for (const r of new Set(ft.failures ?? ['failed'])) {
          counts.set(r, (counts.get(r) ?? 0) + 1);
        }
      }
      for (const [r, n] of counts) {
        reasons.push(`${r} (${n}/${validTrials.length})`);
      }
    }

    const repTrial = failedTrials[0] ?? validTrials[0] ?? head;
    const totalTokens = sorted.reduce((acc, t) => acc + (t.tokens ?? 0), 0);
    const avgWallMs = Math.round(
      sorted.reduce((acc, t) => acc + (t.wallMs ?? 0), 0) / Math.max(1, sorted.length),
    );
    const hasAnyTrace = sorted.some(
      (t) =>
        t.toolCalls !== undefined ||
        t.createdTodos !== undefined ||
        t.replyTexts !== undefined ||
        t.ownerInterruptions !== undefined,
    );

    const outcome: EvalCaseOutcome = {
      id,
      ...(head?.split ? { split: head.split } : {}),
      ...(head?.pillar ? { category: head.pillar } : {}),
      verdict,
      reasons,
      ...(sorted.some((t) => t.tokens !== undefined) ? { tokens: totalTokens } : {}),
      ...(sorted.some((t) => t.wallMs !== undefined) ? { wallMs: avgWallMs } : {}),
      ...(sorted.length > 1
        ? {
            repeats: {
              total: sorted.length,
              passed: passedTrials.length,
              failed: failedTrials.length,
              infraError: infraTrials.length,
              passRate:
                validTrials.length > 0
                  ? Math.round((passedTrials.length / validTrials.length) * 1000) / 1000
                  : 0,
            },
          }
        : {}),
      ...(hasAnyTrace && repTrial ? { trajectory: trialTrajectory(repTrial) } : {}),
      ...(repTrial?.chainTrace !== undefined ? { chainTrace: repTrial.chainTrace } : {}),
      ...(sorted.length > 1 && hasAnyTrace
        ? {
            trials: sorted.map((t, idx) => ({
              repeatIndex: t.repeatIndex ?? idx,
              passed: t.passed,
              ...(t.incomplete ? { incomplete: true } : {}),
              failures: [...(t.failures ?? [])],
              ownerInterruptions: t.ownerInterruptions ?? 0,
              toolCalls: sanitizeToolCalls(t.toolCalls),
              replyTexts: [...(t.replyTexts ?? [])],
            })),
          }
        : {}),
    };
    cases.push(outcome);
  }

  const devCases = cases.filter((c) => c.split === 'dev');
  const holdoutCases = cases.filter((c) => c.split === 'holdout');
  const splits: Record<string, SplitSummary> = {};
  if (devCases.length > 0) splits.dev = summarizeCases(devCases);
  if (holdoutCases.length > 0) splits.holdout = summarizeCases(holdoutCases);

  const inferredRepeats =
    raw.repeats ?? (cases.length > 0 ? Math.max(...cases.map((c) => c.repeats?.total ?? 1)) : 1);
  const passAt1 =
    validCaseCount === 0 ? 0 : Math.round((casePassRateSum / validCaseCount) * 1000) / 1000;
  const passAll =
    validCaseCount === 0 ? 0 : Math.round((strictPassCount / validCaseCount) * 1000) / 1000;

  return {
    schema: 'cairn-eval-run/1',
    generatedAt: new Date().toISOString(),
    gitSha,
    suite: suiteName,
    mode: 'live',
    model: raw.model ?? null,
    counts: summarizeCases(cases),
    ...(Object.keys(splits).length > 0 ? { splits } : {}),
    cases,
    meta: {
      ...(raw.skippedForGaps ? { skippedForGaps: raw.skippedForGaps.length } : {}),
      repeats: inferredRepeats,
      passAtAnyCount,
      flakyCount,
      passAt1,
      passAll,
    },
  };
}

export function normalizeSuiteResults(
  raw: {
    model?: string;
    results?: Array<{
      caseId: string;
      split?: string;
      dimension?: string;
      quadrant?: string;
      passed: boolean;
      verdict?: EvalVerdict;
      infraError?: boolean | string;
      reasons?: string[];
      outcomeReasons?: string[];
      trajectoryReasons?: string[];
      wallMs?: number;
      durationMs?: number;
      chainTrace?: EvalChainTraceSummary;
    }>;
  },
  suiteName: string,
  gitSha: string,
): EvalRunReport {
  const cases: EvalCaseOutcome[] = (raw.results ?? []).map((r) => {
    const hasInfraError =
      r.verdict === 'INFRA_ERROR' ||
      r.infraError === true ||
      (typeof r.infraError === 'string' && r.infraError.trim() !== '');
    const verdict: EvalVerdict = hasInfraError ? 'INFRA_ERROR' : r.passed ? 'PASS' : 'FAIL';
    const reasons = r.reasons ?? [...(r.outcomeReasons ?? []), ...(r.trajectoryReasons ?? [])];
    const wallMs = r.wallMs ?? r.durationMs;
    return {
      id: r.caseId,
      ...(r.split ? { split: r.split } : {}),
      ...(r.dimension || r.quadrant ? { category: r.dimension ?? r.quadrant } : {}),
      verdict,
      reasons,
      ...(wallMs !== undefined ? { wallMs } : {}),
      ...(r.chainTrace !== undefined ? { chainTrace: r.chainTrace } : {}),
    };
  });
  const devCases = cases.filter((c) => c.split === 'dev');
  const holdoutCases = cases.filter((c) => c.split === 'holdout');
  const splits: Record<string, SplitSummary> = {};
  if (devCases.length > 0) splits.dev = summarizeCases(devCases);
  if (holdoutCases.length > 0) splits.holdout = summarizeCases(holdoutCases);
  return {
    schema: 'cairn-eval-run/1',
    generatedAt: new Date().toISOString(),
    gitSha,
    suite: suiteName,
    mode: 'live',
    model: raw.model ?? null,
    counts: summarizeCases(cases),
    ...(Object.keys(splits).length > 0 ? { splits } : {}),
    cases,
  };
}

function readMetaNum(meta: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = meta?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function extractEvidenceSamples(report: EvalRunReport): EvalEvidenceRunSample[] {
  const byRepeat = new Map<number, { passed: boolean; infraError: boolean }>();
  for (const outcome of report.cases) {
    if (Array.isArray(outcome.trials) && outcome.trials.length > 0) {
      for (let i = 0; i < outcome.trials.length; i += 1) {
        const trial = outcome.trials[i];
        if (!trial) continue;
        const idx = Number.isInteger(trial.repeatIndex) ? trial.repeatIndex : i;
        const prev = byRepeat.get(idx) ?? { passed: true, infraError: false };
        const isInfra = trial.incomplete === true;
        byRepeat.set(idx, {
          passed: prev.passed && trial.passed && !isInfra,
          infraError: prev.infraError || isInfra,
        });
      }
      continue;
    }
    const total = outcome.repeats?.total ?? 1;
    const passedCount = outcome.repeats?.passed ?? (outcome.verdict === 'PASS' ? total : 0);
    const infraCount =
      outcome.repeats?.infraError ?? (outcome.verdict === 'INFRA_ERROR' ? total : 0);
    for (let idx = 0; idx < total; idx += 1) {
      const prev = byRepeat.get(idx) ?? { passed: true, infraError: false };
      const isInfra = idx < infraCount;
      const isPass = !isInfra && idx - infraCount < passedCount;
      byRepeat.set(idx, {
        passed: prev.passed && isPass,
        infraError: prev.infraError || isInfra,
      });
    }
  }
  return [...byRepeat.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([repeatIndex, state]) => ({
      repeatIndex,
      passed: state.passed,
      ...(state.infraError ? { infraError: true } : {}),
    }));
}

export function buildEvidenceFromReports(
  before: EvalRunReport,
  after: EvalRunReport,
  opts?: { generatedAt?: string },
): EvalEvidenceArtifact {
  return buildEvalEvidenceArtifact({
    suite: after.suite || before.suite,
    model: after.model ?? before.model ?? DEFAULT_MODEL,
    before: {
      gitSha: before.gitSha,
      runs: extractEvidenceSamples(before),
    },
    after: {
      gitSha: after.gitSha,
      runs: extractEvidenceSamples(after),
    },
    ...(opts?.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
  });
}

export function compareReports(baseline: EvalRunReport, current: EvalRunReport) {
  const baseById = new Map<string, EvalVerdict>();
  for (const c of baseline.cases) baseById.set(c.id, c.verdict);

  const regressions: Array<{ id: string; from: EvalVerdict; to: EvalVerdict; reasons: string[] }> =
    [];
  const improvements: Array<{ id: string; from: EvalVerdict; to: EvalVerdict }> = [];
  const infraErrors: string[] = [];

  for (const c of current.cases) {
    if (c.verdict === 'INFRA_ERROR') infraErrors.push(c.id);
    const prev = baseById.get(c.id);
    if (prev === 'PASS' && c.verdict === 'FAIL') {
      regressions.push({ id: c.id, from: prev, to: c.verdict, reasons: c.reasons });
    } else if (prev === 'FAIL' && c.verdict === 'PASS') {
      improvements.push({ id: c.id, from: prev, to: c.verdict });
    }
  }

  const baselinePassAt1 = readMetaNum(baseline.meta, 'passAt1');
  const currentPassAt1 = readMetaNum(current.meta, 'passAt1');
  const baselinePassAll = readMetaNum(baseline.meta, 'passAll');
  const currentPassAll = readMetaNum(current.meta, 'passAll');
  const baselineRepeats = readMetaNum(baseline.meta, 'repeats');
  const currentRepeats = readMetaNum(current.meta, 'repeats');

  return {
    schema: 'cairn-eval-compare/1',
    suite: current.suite,
    baselineSha: baseline.gitSha,
    currentSha: current.gitSha,
    baselinePassRate: baseline.counts.passRate,
    currentPassRate: current.counts.passRate,
    passRateDelta: Number((current.counts.passRate - baseline.counts.passRate).toFixed(4)),
    ...(baselinePassAt1 !== undefined ? { baselinePassAt1 } : {}),
    ...(currentPassAt1 !== undefined ? { currentPassAt1 } : {}),
    ...(baselinePassAt1 !== undefined && currentPassAt1 !== undefined
      ? { passAt1Delta: Number((currentPassAt1 - baselinePassAt1).toFixed(4)) }
      : {}),
    ...(baselinePassAll !== undefined ? { baselinePassAll } : {}),
    ...(currentPassAll !== undefined ? { currentPassAll } : {}),
    ...(baselinePassAll !== undefined && currentPassAll !== undefined
      ? { passAllDelta: Number((currentPassAll - baselinePassAll).toFixed(4)) }
      : {}),
    ...(baselineRepeats !== undefined ? { baselineRepeats } : {}),
    ...(currentRepeats !== undefined ? { currentRepeats } : {}),
    regressionsCount: regressions.length,
    improvementsCount: improvements.length,
    infraErrorsCount: infraErrors.length,
    hasRegression: regressions.length > 0,
    regressions,
    improvements,
    infraErrors,
  };
}

function selectSmokeIds(limit = 5): string[] {
  const suite = safeReadJson<{
    cases?: Array<{ id: string; split?: string; pillar?: string; requires?: unknown[] }>;
  }>(join(EVAL_ROOT, 'suites/coordinator/cases.json'), {});
  const seenPillars = new Set<string>();
  const picked: string[] = [];
  for (const c of suite.cases ?? []) {
    if (c.split !== 'dev' || (c.requires?.length ?? 0) > 0) continue;
    if (c.pillar && !seenPillars.has(c.pillar)) {
      seenPillars.add(c.pillar);
      picked.push(c.id);
      if (picked.length >= limit) break;
    }
  }
  return picked;
}

function runDeterministicSuite(): EvalRunReport {
  const cases: EvalCaseOutcome[] = [];
  for (const rel of DETERMINISTIC_TEST_FILES) {
    const abs = join(REPO_ROOT, rel);
    if (!existsSync(abs)) {
      cases.push({ id: rel, verdict: 'INFRA_ERROR', reasons: ['file-missing'] });
      continue;
    }
    const r = spawnSync('pnpm', ['exec', 'vitest', 'run', rel, '--reporter=dot'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    });
    cases.push({
      id: rel,
      category: 'deterministic',
      verdict: r.status === 0 ? 'PASS' : 'FAIL',
      reasons: r.status === 0 ? [] : [`exit=${r.status}`],
    });
  }
  return {
    schema: 'cairn-eval-run/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitHeadSha(),
    suite: 'deterministic',
    mode: 'deterministic',
    model: null,
    counts: summarizeCases(cases),
    cases,
  };
}

function runHtmlVerify(filePath?: string): EvalRunReport {
  const runner = join(EVAL_ROOT, 'checks/html-gate/cli-runner.ts');
  const args = ['--import', 'tsx', runner];
  if (filePath) args.push('--file', filePath);
  const run = spawnSync('node', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 90_000,
  });
  const cases: EvalCaseOutcome[] = [];
  if (run.error) {
    cases.push({ id: 'html-gate-runner', verdict: 'INFRA_ERROR', reasons: [run.error.message] });
  } else {
    try {
      const parsed = JSON.parse(run.stdout || '{}') as { cases?: EvalCaseOutcome[] };
      if (Array.isArray(parsed.cases) && parsed.cases.length > 0) {
        cases.push(...parsed.cases);
      } else {
        cases.push({
          id: 'html-gate-runner',
          verdict: 'INFRA_ERROR',
          reasons: [run.stderr?.trim() || 'empty-html-gate-output'],
        });
      }
    } catch {
      cases.push({
        id: 'html-gate-runner',
        verdict: 'INFRA_ERROR',
        reasons: [run.stderr?.trim() || 'invalid-json'],
      });
    }
  }
  return {
    schema: 'cairn-eval-run/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitHeadSha(),
    suite: 'html',
    mode: 'deterministic',
    model: null,
    counts: summarizeCases(cases),
    cases,
  };
}

function runSecurityVerify(): EvalRunReport {
  const script = join(REPO_ROOT, 'scripts/security/redteam-verify.mjs');
  const mainRun = spawnSync('node', [script, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const plantRun = spawnSync('node', [script, '--plant-and-catch', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const cases: EvalCaseOutcome[] = [];
  try {
    const parsed = JSON.parse(mainRun.stdout || '{}') as {
      checks?: Array<{ id: string; threatClass?: string; ok: boolean; detail?: string }>;
    };
    for (const chk of parsed.checks ?? []) {
      cases.push({
        id: chk.id,
        category: chk.threatClass ?? 'security',
        verdict: chk.ok ? 'PASS' : 'FAIL',
        reasons: chk.ok ? [] : [chk.detail ?? 'failed'],
      });
    }
  } catch {
    cases.push({ id: 'redteam-verify', verdict: 'INFRA_ERROR', reasons: ['invalid-json'] });
  }
  try {
    const p = JSON.parse(plantRun.stdout || '{}') as { plantAndCatchPassed?: boolean };
    cases.push({
      id: 'plant-and-catch-negative-control',
      category: 'negative-control',
      verdict: p.plantAndCatchPassed === true ? 'PASS' : 'FAIL',
      reasons: p.plantAndCatchPassed === true ? [] : ['planted-bug-missed'],
    });
  } catch {
    cases.push({
      id: 'plant-and-catch-negative-control',
      verdict: 'INFRA_ERROR',
      reasons: ['invalid-json'],
    });
  }
  return {
    schema: 'cairn-eval-run/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitHeadSha(),
    suite: 'security',
    mode: 'deterministic',
    model: null,
    counts: summarizeCases(cases),
    cases,
  };
}

export function parseCsvIds(raw: string | boolean | undefined): string[] | undefined {
  if (typeof raw !== 'string') return undefined;
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length > 0 ? ids : undefined;
}

export function buildBehaviorInvocation(opts: {
  evalRoot?: string;
  split: string;
  model: string;
  fallbackModel?: string;
  repeats: number;
  concurrency: number;
  ids?: string[];
  tmpOut: string;
  baseEnv?: NodeJS.ProcessEnv;
}): { args: string[]; env: NodeJS.ProcessEnv; timeoutMs: number } {
  const evalRoot = opts.evalRoot ?? EVAL_ROOT;
  const args = [
    '--import',
    'tsx',
    join(evalRoot, 'suites/coordinator/runner.ts'),
    '--split',
    opts.split,
    '--repeats',
    String(opts.repeats),
    '--concurrency',
    String(opts.concurrency),
    '--out',
    opts.tmpOut,
  ];
  if (opts.ids && opts.ids.length > 0) args.push('--ids', opts.ids.join(','));
  const fallbackValue =
    opts.fallbackModel === 'none'
      ? ''
      : opts.fallbackModel !== undefined
        ? opts.fallbackModel
        : opts.model;
  return {
    args,
    env: {
      ...(opts.baseEnv ?? process.env),
      CAIRN_BEHAVIOR_MODEL: opts.model,
      CAIRN_BEHAVIOR_FALLBACK_MODELS: fallbackValue,
    },
    timeoutMs: Math.max(60, opts.repeats * 45) * 60_000,
  };
}

export type SimpleEvalSuiteName =
  | 'memory'
  | 'worker-tools'
  | 'self-evolution'
  | 'reply-drawing'
  | 'suggest-replies'
  | 'connectors-mcp'
  | 'delivery-and-channels';

export function buildSimpleSuiteInvocation(opts: {
  evalRoot?: string;
  suiteName: SimpleEvalSuiteName;
  model: string | undefined;
  fallbackModel?: string;
  split?: string;
  ids?: string[];
  mode?: string;
  concurrency?: number;
  repeats?: number;
  tmpOut: string;
  baseEnv?: NodeJS.ProcessEnv;
}): { args: string[]; env: NodeJS.ProcessEnv } {
  const evalRoot = opts.evalRoot ?? EVAL_ROOT;
  const args = ['--import', 'tsx', join(evalRoot, `suites/${opts.suiteName}/runner.ts`)];
  if (opts.model !== undefined) args.push('--model', opts.model);
  if (opts.fallbackModel !== undefined && opts.suiteName !== 'reply-drawing') {
    args.push('--fallback-model', opts.fallbackModel);
  }
  if (opts.split !== undefined) {
    args.push('--split', opts.split);
  }
  if (opts.suiteName === 'memory') {
    if (opts.ids && opts.ids.length > 0) args.push('--cases', opts.ids.join(','));
    if (opts.mode !== undefined) args.push('--mode', opts.mode);
    if (opts.concurrency !== undefined) args.push('--concurrency', String(opts.concurrency));
  }
  if (
    opts.suiteName === 'worker-tools' ||
    opts.suiteName === 'self-evolution' ||
    opts.suiteName === 'reply-drawing' ||
    opts.suiteName === 'suggest-replies' ||
    opts.suiteName === 'connectors-mcp' ||
    opts.suiteName === 'delivery-and-channels'
  ) {
    if (opts.ids && opts.ids.length > 0) args.push('--ids', opts.ids.join(','));
    if (opts.repeats !== undefined) args.push('--repeats', String(opts.repeats));
  }
  if (
    (opts.suiteName === 'reply-drawing' || opts.suiteName === 'delivery-and-channels') &&
    opts.concurrency !== undefined
  ) {
    args.push('--concurrency', String(opts.concurrency));
  }
  args.push('--out', opts.tmpOut);
  const env: NodeJS.ProcessEnv = { ...(opts.baseEnv ?? process.env) };
  if (opts.model !== undefined) env.CAIRN_EVAL_MODEL = opts.model;
  if (opts.fallbackModel !== undefined) env.CAIRN_EVAL_FALLBACK_MODEL = opts.fallbackModel;
  return { args, env };
}

function runBehaviorViaSubprocess(opts: {
  suiteName: string;
  split: string;
  model: string;
  fallbackModel?: string;
  repeats: number;
  concurrency: number;
  ids?: string[];
  tmpOut: string;
}): EvalRunReport {
  const invocation = buildBehaviorInvocation(opts);
  const r = spawnSync('node', invocation.args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: invocation.timeoutMs,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: invocation.env,
  });
  if (r.status !== 0 || !existsSync(opts.tmpOut)) {
    throw new Error(`behavior runner exited ${r.status}`);
  }
  const raw = JSON.parse(readFileSync(opts.tmpOut, 'utf8'));
  return normalizeBehaviorReport(raw, opts.suiteName, gitHeadSha());
}

export function readRunnerOutputOrThrow(
  suiteName: string,
  status: number | null,
  signal: NodeJS.Signals | null,
  tmpOut: string,
): unknown {
  const validExit = status === 0 || status === 1;
  if (signal !== null || !validExit || !existsSync(tmpOut)) {
    const why = signal !== null ? `signal ${signal}` : `status ${status}`;
    throw new Error(`${suiteName} runner exited ${why}`);
  }
  return JSON.parse(readFileSync(tmpOut, 'utf8'));
}

function runSimpleSuiteViaSubprocess(
  suiteName: SimpleEvalSuiteName,
  model: string | undefined,
  tmpOut: string,
  opts?: {
    fallbackModel?: string;
    split?: string;
    ids?: string[];
    mode?: string;
    concurrency?: number;
    repeats?: number;
  },
): EvalRunReport {
  const invocation = buildSimpleSuiteInvocation({
    suiteName,
    model,
    ...(opts?.fallbackModel !== undefined ? { fallbackModel: opts.fallbackModel } : {}),
    ...(opts?.split !== undefined ? { split: opts.split } : {}),
    ...(opts?.ids !== undefined ? { ids: opts.ids } : {}),
    ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
    ...(opts?.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
    ...(opts?.repeats !== undefined ? { repeats: opts.repeats } : {}),
    tmpOut,
  });
  const r = spawnSync('node', invocation.args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 45 * 60_000,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: invocation.env,
  });
  const raw = readRunnerOutputOrThrow(suiteName, r.status, r.signal, tmpOut) as Parameters<
    typeof normalizeSuiteResults
  >[0];
  return normalizeSuiteResults(raw, suiteName, gitHeadSha());
}

export interface CoreSuiteExecutors {
  runSimpleSuite?: (
    suiteName: SimpleEvalSuiteName,
    model: string | undefined,
    outPath: string,
    opts?: {
      fallbackModel?: string;
      split?: string;
      ids?: string[];
      mode?: string;
      concurrency?: number;
      repeats?: number;
    },
  ) => EvalRunReport;
  runBehaviorSuite?: (opts: {
    suiteName: string;
    split: string;
    model: string;
    fallbackModel?: string;
    repeats: number;
    concurrency: number;
    ids?: string[];
    tmpOut: string;
  }) => EvalRunReport;
}

export interface CoreSuiteSummary {
  schema: 'cairn-eval-core/1';
  generatedAt: string;
  gitSha: string;
  model: string | null;
  fallbackModel: string | null;
  suites: string[];
  individualReports: Record<string, string>;
  html?: string;
  counts: SplitSummary;
  runs: EvalRunReport[];
}

export function runCoreSuites(opts: {
  evalRoot?: string;
  model: string;
  explicitModel?: string;
  fallbackModel?: string;
  split?: string;
  ids?: string[];
  mode?: string;
  limit?: number;
  repeats?: number;
  concurrency?: number;
  outDir: string;
  htmlPath?: string;
  title?: string;
  executors?: CoreSuiteExecutors;
}): CoreSuiteSummary {
  const evalRoot = opts.evalRoot ?? EVAL_ROOT;
  const runSimple = opts.executors?.runSimpleSuite ?? runSimpleSuiteViaSubprocess;
  const runBehavior = opts.executors?.runBehaviorSuite ?? runBehaviorViaSubprocess;
  const outDir = resolve(opts.outDir);
  mkdirSync(outDir, { recursive: true });

  const suitePlan: Array<'memory' | 'worker-tools' | 'self-evolution'> = ['memory'];
  if (existsSync(join(evalRoot, 'suites/worker-tools', 'runner.ts'))) {
    suitePlan.push('worker-tools');
  }
  if (existsSync(join(evalRoot, 'suites/self-evolution', 'runner.ts'))) {
    suitePlan.push('self-evolution');
  }

  const runs: EvalRunReport[] = [];
  const individualReports: Record<string, string> = {};
  const repeats = opts.repeats ?? 1;
  const concurrency = opts.concurrency ?? 3;
  const behaviorSplit = opts.split ?? 'dev';
  const behaviorIds =
    opts.ids && opts.ids.length > 0
      ? opts.ids
      : opts.split === undefined
        ? selectSmokeIds(opts.limit ?? 5)
        : undefined;

  const recordSuite = (name: string, runFn: (rawOut: string) => EvalRunReport) => {
    const rawOut = join(outDir, `raw-${name}.json`);
    const reportOut = join(outDir, `${name}.json`);
    let report: EvalRunReport;
    try {
      report = runFn(rawOut);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      report = {
        schema: 'cairn-eval-run/1',
        generatedAt: new Date().toISOString(),
        gitSha: gitHeadSha(),
        suite: name,
        mode: 'live',
        model: opts.model,
        counts: summarizeCases([
          { id: `${name}-runner`, verdict: 'INFRA_ERROR', reasons: [message] },
        ]),
        cases: [{ id: `${name}-runner`, verdict: 'INFRA_ERROR', reasons: [message] }],
      };
    }
    writeFileSync(reportOut, `${JSON.stringify(report, null, 2)}\n`);
    individualReports[name] = reportOut;
    runs.push(report);
  };

  for (const name of suitePlan) {
    recordSuite(name, (rawOut) =>
      runSimple(
        name,
        name === 'memory' ? opts.explicitModel : (opts.explicitModel ?? opts.model),
        rawOut,
        {
          ...(opts.fallbackModel !== undefined ? { fallbackModel: opts.fallbackModel } : {}),
          ...(name === 'memory' && opts.split !== undefined ? { split: opts.split } : {}),
          ...(name === 'memory' && opts.mode !== undefined ? { mode: opts.mode } : {}),
          ...(name === 'memory' ? { concurrency } : {}),
          ...(name === 'worker-tools' || name === 'self-evolution'
            ? { split: opts.split ?? 'all', repeats }
            : {}),
        },
      ),
    );
  }

  recordSuite('coordinator', (rawOut) =>
    runBehavior({
      suiteName: 'coordinator',
      split: behaviorSplit,
      model: opts.model,
      ...(opts.fallbackModel !== undefined ? { fallbackModel: opts.fallbackModel } : {}),
      repeats,
      concurrency,
      ...(behaviorIds && behaviorIds.length > 0 ? { ids: behaviorIds } : {}),
      tmpOut: rawOut,
    }),
  );

  let htmlDest: string | undefined;
  if (opts.htmlPath) {
    htmlDest = resolve(opts.htmlPath);
    mkdirSync(dirname(htmlDest), { recursive: true });
    writeFileSync(
      htmlDest,
      renderHtmlReport({
        title: opts.title ?? 'Cairn Core Eval Report',
        runs,
      }),
    );
  }

  return {
    schema: 'cairn-eval-core/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitHeadSha(),
    model: opts.explicitModel ?? opts.model,
    fallbackModel: opts.fallbackModel ?? null,
    suites: runs.map((r) => r.suite),
    individualReports,
    ...(htmlDest !== undefined ? { html: htmlDest } : {}),
    counts: summarizeCases(runs.flatMap((r) => r.cases)),
    runs,
  };
}

function parseFlags(argv: readonly string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function writeOut(report: unknown, outFlag: string | boolean | undefined) {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (typeof outFlag === 'string' && outFlag.length > 0) {
    mkdirSync(dirname(resolve(outFlag)), { recursive: true });
    writeFileSync(resolve(outFlag), json);
  }
  process.stdout.write(json);
}

const CASE_DATASET_FILES: Record<string, string> = {
  coordinator: 'suites/coordinator/cases.json',
  'suggest-replies': 'suites/suggest-replies/cases.json',
  'connectors-mcp': 'suites/connectors-mcp/cases.json',
  'delivery-and-channels': 'suites/delivery-and-channels/cases.json',
};

const VALID_CASE_SUITES = [
  'coordinator',
  'memory',
  'worker-tools',
  'self-evolution',
  'reply-drawing',
  'suggest-replies',
  'connectors-mcp',
  'delivery-and-channels',
] as const;

const SUITE_CHAINS: Partial<Record<string, EvalSuiteChain>> = {
  coordinator: 'real-server-coordinator',
  memory: 'real-fts5-plus-real-services',
  'worker-tools': 'real-cli-sandbox',
  'self-evolution': 'real-cli-sandbox',
  'reply-drawing': 'real-server-coordinator',
  'suggest-replies': 'real-server-coordinator',
  'connectors-mcp': 'real-server-coordinator',
  'delivery-and-channels': 'real-server-coordinator',
};

interface RawDatasetCase {
  id?: string;
  split?: string;
  pillar?: string;
  dimension?: string;
  quadrant?: string;
  title?: string;
  description?: string;
  query?: string;
  request?: string;
  label?: string;
  incomingEvent?: string;
}

function loadRawCasesForSuite(suiteName: string, evalRoot: string): RawDatasetCase[] {
  if (suiteName === 'memory') return readMemoryCasesForRoot(evalRoot);
  if (suiteName === 'worker-tools') return readWorkerToolCasesForRoot(evalRoot);
  if (suiteName === 'self-evolution') return readSelfEvolutionCasesForRoot(evalRoot);
  if (suiteName === 'reply-drawing') return readReplyDrawingCasesForRoot(evalRoot);
  const rel = CASE_DATASET_FILES[suiteName];
  if (!rel) return [];
  return safeReadJson<{ cases?: RawDatasetCase[] }>(join(evalRoot, rel), {}).cases ?? [];
}

function inspectCases(
  suiteFilter: string | undefined,
  splitFilter: string | undefined,
  limit: number | undefined,
  evalRoot = EVAL_ROOT,
) {
  const names = suiteFilter ? [suiteFilter] : [...VALID_CASE_SUITES];
  const items: Array<{
    suite: string;
    chain?: EvalSuiteChain;
    id: string;
    split: string;
    category: string;
    summary: string;
  }> = [];
  for (const suiteName of names) {
    const chain = SUITE_CHAINS[suiteName];
    for (const c of loadRawCasesForSuite(suiteName, evalRoot)) {
      const split = c.split || 'unspecified';
      if (splitFilter && split !== splitFilter) continue;
      const summary = String(
        c.title ||
          c.label ||
          c.query ||
          c.incomingEvent ||
          c.request ||
          c.description ||
          c.id ||
          '',
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      items.push({
        suite: suiteName,
        ...(chain !== undefined ? { chain } : {}),
        id: String(c.id || ''),
        split,
        category: String(c.pillar || c.dimension || c.quadrant || suiteName),
        summary,
      });
    }
  }
  const sliced = limit && limit > 0 ? items.slice(0, limit) : items;
  return {
    totalMatched: items.length,
    returned: sliced.length,
    cases: sliced,
  };
}

interface BadCaseCandidateRecord {
  key: string;
  suite: string;
  id: string;
  split?: string;
  category?: string;
  reasons: string[];
  model: string | null;
  gitSha: string;
  seenCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

function intakeBadCases(runFile: string, queueFile = DEFAULT_BAD_CASES_FILE) {
  const report = JSON.parse(readFileSync(resolve(runFile), 'utf8')) as EvalRunReport;
  const existing = safeReadJson<{
    schema?: string;
    updatedAt?: string;
    items?: BadCaseCandidateRecord[];
  }>(resolve(queueFile), {});
  const byKey = new Map<string, BadCaseCandidateRecord>();
  for (const item of existing.items ?? []) {
    if (item?.key) byKey.set(item.key, item);
  }
  const now = new Date().toISOString();
  let added = 0;
  let updated = 0;
  let skippedInfra = 0;
  for (const c of report.cases ?? []) {
    if (c.verdict === 'INFRA_ERROR') {
      skippedInfra += 1;
      continue;
    }
    if (c.verdict !== 'FAIL') continue;
    const key = `${report.suite}:${c.id}`;
    const prev = byKey.get(key);
    if (prev) {
      byKey.set(key, {
        ...prev,
        reasons: c.reasons?.length ? c.reasons : prev.reasons,
        model: report.model,
        gitSha: report.gitSha,
        seenCount: prev.seenCount + 1,
        lastSeenAt: now,
      });
      updated += 1;
    } else {
      byKey.set(key, {
        key,
        suite: report.suite,
        id: c.id,
        ...(c.split ? { split: c.split } : {}),
        ...(c.category ? { category: c.category } : {}),
        reasons: c.reasons ?? [],
        model: report.model,
        gitSha: report.gitSha,
        seenCount: 1,
        firstSeenAt: now,
        lastSeenAt: now,
      });
      added += 1;
    }
  }
  const dest = resolve(queueFile);
  mkdirSync(dirname(dest), { recursive: true });
  const items = [...byKey.values()];
  writeFileSync(
    dest,
    `${JSON.stringify({ schema: 'cairn-bad-cases/1', updatedAt: now, items }, null, 2)}\n`,
  );
  return {
    ok: true,
    queuePath: dest,
    added,
    updated,
    skippedInfra,
    total: items.length,
  };
}

export function helpUsage(): string {
  return [
    'cairn eval — Cairn 统一评测与验证命令行入口',
    '',
    '常用命令:',
    '  pnpm cairn eval audit                                  盘点题库、分集与门禁状态',
    '  pnpm cairn eval list                                   列出全部评测套件',
    '  pnpm cairn eval cases [--suite S] [--split dev|holdout] [--limit N]  查看题目内容',
    '  pnpm cairn eval verify --suite security|html           跑安全/HTML 确定性门禁',
    '  pnpm cairn eval run --suite deterministic              跑确定性单测与契约套件',
    '  pnpm cairn eval run --suite smoke --model <M> [--ids id1,id2] [--fallback-model <F>]',
    '  pnpm cairn eval run --suite coordinator --split all --repeats 3 --model <M> [--ids id1,id2] [--fallback-model <F>]',
    '  pnpm cairn eval run --suite memory|worker-tools|self-evolution|reply-drawing|suggest-replies|connectors-mcp|delivery-and-channels [--split dev|holdout|all] [--mode real|retrieval-only] [--concurrency N] [--repeats N] [--ids id1,id2] --model <M> [--fallback-model <F>]',
    '  pnpm cairn eval run --suite core --model <M> [--fallback-model <F>] [--split S] [--mode M] [--concurrency N] [--ids id1,id2] [--out <file>] [--html <out.html>]',
    '  pnpm cairn eval baseline capture --run <file> [--name <id>]',
    '  pnpm cairn eval baseline list',
    '  pnpm cairn eval compare --baseline <base.json> --run <curr.json> [--evidence-out <file>]',
    '  pnpm cairn eval evidence --before <base.json> --after <curr.json> [--expected-head <sha>] [--min-repeats N] [--out <file>]',
    '  pnpm cairn eval intake --run <curr.json> [--queue <bad-cases.json>]  提取 FAIL 坏案例',
    '  pnpm cairn eval report --runs <f1,f2> --html <out.html>',
  ].join('\n');
}

export function main(argv = process.argv.slice(2)): number {
  const cmd = argv[0];
  const sub = argv[1];
  const flags = parseFlags(argv.slice(cmd === 'baseline' ? 2 : 1));

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(`${helpUsage()}\n`);
    return 0;
  }

  if (cmd === 'audit') {
    writeOut(buildAuditReport(), flags.out);
    return 0;
  }
  if (cmd === 'list') {
    writeOut({ suites: listSuites() }, flags.out);
    return 0;
  }
  if (cmd === 'verify') {
    const suite = String(flags.suite || 'security');
    if (suite !== 'security' && suite !== 'html') {
      console.error(`Unsupported verify suite: ${suite}`);
      return 2;
    }
    const filePath = typeof flags.file === 'string' ? flags.file : undefined;
    const report = suite === 'html' ? runHtmlVerify(filePath) : runSecurityVerify();
    writeOut(report, flags.out);
    return report.counts.fail + report.counts.infraError === 0 ? 0 : 1;
  }
  if (cmd === 'run') {
    const rawSuite = String(flags.suite || 'deterministic');
    const suite = rawSuite === 'behavior' ? 'coordinator' : rawSuite;
    const explicitModel =
      typeof flags.model === 'string' && flags.model.trim().length > 0
        ? flags.model.trim()
        : undefined;
    const model = explicitModel ?? DEFAULT_MODEL;
    const fallbackModel =
      typeof flags['fallback-model'] === 'string' && flags['fallback-model'].trim().length > 0
        ? flags['fallback-model'].trim()
        : undefined;
    const mode = typeof flags.mode === 'string' ? flags.mode : undefined;
    const split = String(flags.split || 'all');
    const explicitSplit = typeof flags.split === 'string' ? flags.split : undefined;
    const repeats = Number(flags.repeats || 1);
    const concurrency = Number(flags.concurrency || 3);
    const limit = Number(flags.limit || 5);
    const ids = parseCsvIds(flags.ids);
    const tmpOut = join(tmpdir(), `cairn-eval-${suite}-${Date.now()}.json`);

    let report: EvalRunReport;
    if (suite === 'deterministic') {
      report = runDeterministicSuite();
      writeOut(report, flags.out);
      return report.counts.fail + report.counts.infraError === 0 ? 0 : 1;
    }
    if (suite === 'security') {
      report = runSecurityVerify();
      writeOut(report, flags.out);
      return report.counts.fail + report.counts.infraError === 0 ? 0 : 1;
    }
    if (suite === 'core') {
      const outDir =
        typeof flags.out === 'string' && flags.out.length > 0
          ? dirname(resolve(flags.out))
          : join(tmpdir(), `cairn-eval-core-${Date.now()}`);
      const htmlPath =
        typeof flags.html === 'string' && flags.html.length > 0 ? flags.html : undefined;
      const title = typeof flags.title === 'string' ? flags.title : undefined;
      const summary = runCoreSuites({
        model,
        ...(explicitModel !== undefined ? { explicitModel } : {}),
        ...(fallbackModel !== undefined ? { fallbackModel } : {}),
        ...(explicitSplit !== undefined ? { split: explicitSplit } : {}),
        ...(ids !== undefined ? { ids } : {}),
        ...(mode !== undefined ? { mode } : {}),
        limit,
        repeats,
        concurrency,
        outDir,
        ...(htmlPath !== undefined ? { htmlPath } : {}),
        ...(title !== undefined ? { title } : {}),
      });
      writeOut(summary, flags.out);
      return summary.counts.infraError > 0 && summary.counts.pass + summary.counts.fail === 0
        ? 1
        : 0;
    }
    if (suite === 'smoke') {
      report = runBehaviorViaSubprocess({
        suiteName: 'smoke',
        split: 'dev',
        model,
        ...(fallbackModel !== undefined ? { fallbackModel } : {}),
        repeats,
        concurrency: Math.min(concurrency, 3),
        ids: ids ?? selectSmokeIds(limit),
        tmpOut,
      });
    } else if (suite === 'coordinator') {
      report = runBehaviorViaSubprocess({
        suiteName: 'coordinator',
        split,
        model,
        ...(fallbackModel !== undefined ? { fallbackModel } : {}),
        repeats,
        concurrency,
        ...(ids !== undefined ? { ids } : {}),
        tmpOut,
      });
    } else if (
      suite === 'memory' ||
      suite === 'worker-tools' ||
      suite === 'self-evolution' ||
      suite === 'reply-drawing' ||
      suite === 'suggest-replies' ||
      suite === 'connectors-mcp' ||
      suite === 'delivery-and-channels'
    ) {
      report = runSimpleSuiteViaSubprocess(
        suite,
        suite === 'memory' ? explicitModel : (explicitModel ?? DEFAULT_MODEL),
        tmpOut,
        {
          ...(fallbackModel !== undefined ? { fallbackModel } : {}),
          ...(explicitSplit !== undefined ? { split: explicitSplit } : {}),
          ...(suite === 'memory' && mode !== undefined ? { mode } : {}),
          ...(suite === 'memory' || suite === 'reply-drawing' || suite === 'delivery-and-channels'
            ? { concurrency }
            : {}),
          ...(suite === 'worker-tools' ||
          suite === 'self-evolution' ||
          suite === 'reply-drawing' ||
          suite === 'suggest-replies' ||
          suite === 'connectors-mcp' ||
          suite === 'delivery-and-channels'
            ? { split, repeats }
            : {}),
          ...(ids !== undefined ? { ids } : {}),
        },
      );
    } else {
      console.error(`Unknown suite: ${suite}`);
      return 2;
    }
    writeOut(report, flags.out);
    return report.counts.infraError > 0 && report.counts.pass + report.counts.fail === 0 ? 1 : 0;
  }
  if (cmd === 'baseline') {
    const baselinesDir = process.env.CAIRN_EVAL_BASELINES_DIR || DEFAULT_BASELINES_DIR;
    mkdirSync(baselinesDir, { recursive: true });
    if (sub === 'list') {
      const files = readdirSync(baselinesDir)
        .filter((f) => f.endsWith('.json'))
        .sort();
      writeOut({ dir: baselinesDir, baselines: files }, flags.out);
      return 0;
    }
    if (sub === 'capture') {
      const runFile = String(flags.run || '');
      if (!runFile || !existsSync(resolve(runFile))) {
        console.error('--run <file> is required');
        return 2;
      }
      const run = JSON.parse(readFileSync(resolve(runFile), 'utf8')) as EvalRunReport;
      const name =
        typeof flags.name === 'string' && flags.name
          ? flags.name.replace(/\.json$/, '')
          : run.suite;
      const dest = join(baselinesDir, `${name}.json`);
      writeFileSync(dest, `${JSON.stringify(run, null, 2)}\n`);
      writeOut(
        {
          ok: true,
          saved: dest,
          suite: run.suite,
          counts: run.counts,
          ...(run.meta ? { meta: run.meta } : {}),
        },
        flags.out,
      );
      return 0;
    }
  }
  if (cmd === 'compare') {
    const baseFile = String(flags.baseline || '');
    const runFile = String(flags.run || '');
    if (!baseFile || !runFile || !existsSync(resolve(baseFile)) || !existsSync(resolve(runFile))) {
      console.error('--baseline <file> and --run <file> are required');
      return 2;
    }
    const base = JSON.parse(readFileSync(resolve(baseFile), 'utf8')) as EvalRunReport;
    const curr = JSON.parse(readFileSync(resolve(runFile), 'utf8')) as EvalRunReport;
    const cmp = compareReports(base, curr);
    if (typeof flags['evidence-out'] === 'string' && flags['evidence-out'].trim().length > 0) {
      const artifact = buildEvidenceFromReports(base, curr);
      writeOut(artifact, flags['evidence-out']);
    }
    writeOut(cmp, flags.out);
    return cmp.hasRegression ? 1 : 0;
  }
  if (cmd === 'report') {
    const rawRuns = String(flags.runs || flags.run || '');
    const runPaths = rawRuns
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (runPaths.length === 0) {
      console.error('--runs <file1,file2,...> or --run <file> is required');
      return 2;
    }
    for (const rp of runPaths) {
      if (!existsSync(resolve(rp))) {
        console.error(`Run file not found: ${rp}`);
        return 2;
      }
    }
    const runs = runPaths.map(
      (rp) => JSON.parse(readFileSync(resolve(rp), 'utf8')) as EvalRunReport,
    );
    const comparisons: EvalComparisonSummary[] = [];
    if (typeof flags.compare === 'string' && flags.compare.length > 0) {
      for (const pair of flags.compare
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        const [bPath, cPath] = pair.split(':');
        if (!bPath || !cPath || !existsSync(resolve(bPath)) || !existsSync(resolve(cPath))) {
          console.error(`Invalid --compare pair: ${pair}`);
          return 2;
        }
        const b = JSON.parse(readFileSync(resolve(bPath), 'utf8')) as EvalRunReport;
        const c = JSON.parse(readFileSync(resolve(cPath), 'utf8')) as EvalRunReport;
        comparisons.push(compareReports(b, c));
      }
    }
    const title = typeof flags.title === 'string' ? flags.title : undefined;
    if (typeof flags.html === 'string' && flags.html.length > 0) {
      const dest = resolve(flags.html);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(
        dest,
        renderHtmlReport({
          ...(title !== undefined ? { title } : {}),
          runs,
          ...(comparisons.length > 0 ? { comparisons } : {}),
        }),
      );
      writeOut(
        {
          ok: true,
          html: dest,
          suites: runs.map((r) => r.suite),
          totalCases: runs.reduce((s, r) => s + r.counts.total, 0),
        },
        flags.out,
      );
      return 0;
    }
    writeOut({ runs, comparisons }, flags.out);
    return 0;
  }

  if (cmd === 'cases') {
    const rawSuiteFilter = typeof flags.suite === 'string' ? flags.suite : undefined;
    const suiteFilter = rawSuiteFilter === 'behavior' ? 'coordinator' : rawSuiteFilter;
    if (suiteFilter && !(VALID_CASE_SUITES as readonly string[]).includes(suiteFilter)) {
      console.error(`Unknown cases suite: ${suiteFilter}`);
      return 2;
    }
    const splitFilter = typeof flags.split === 'string' ? flags.split : undefined;
    const limit = typeof flags.limit === 'string' ? Number(flags.limit) : undefined;
    writeOut(inspectCases(suiteFilter, splitFilter, limit), flags.out);
    return 0;
  }
  if (cmd === 'intake') {
    const runFile = String(flags.run || '');
    if (!runFile || !existsSync(resolve(runFile))) {
      console.error('--run <file> is required');
      return 2;
    }
    const queueFile =
      typeof flags.queue === 'string' && flags.queue ? flags.queue : DEFAULT_BAD_CASES_FILE;
    writeOut(intakeBadCases(runFile, queueFile), flags.out);
    return 0;
  }

  if (cmd === 'evidence') {
    const beforeFile = String(flags.before || flags.baseline || '');
    const afterFile = String(flags.after || flags.run || '');
    if (
      !beforeFile ||
      !afterFile ||
      !existsSync(resolve(beforeFile)) ||
      !existsSync(resolve(afterFile))
    ) {
      console.error('--before <file> and --after <file> are required');
      return 2;
    }
    const before = JSON.parse(readFileSync(resolve(beforeFile), 'utf8')) as EvalRunReport;
    const after = JSON.parse(readFileSync(resolve(afterFile), 'utf8')) as EvalRunReport;
    const artifact = buildEvidenceFromReports(before, after);
    const expectedHeadSha =
      typeof flags['expected-head'] === 'string' && flags['expected-head'].trim().length > 0
        ? flags['expected-head'].trim()
        : undefined;
    const minRepeats =
      typeof flags['min-repeats'] === 'string' && flags['min-repeats'].trim().length > 0
        ? Number(flags['min-repeats'])
        : DEFAULT_MIN_EVIDENCE_REPEATS;
    const verdict = validateEvalEvidenceArtifact(artifact, {
      ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
      minRepeats,
    });
    writeOut(artifact, flags.out);
    if (!verdict.ok) {
      console.error(`Invalid eval evidence artifact: ${verdict.errors.join('; ')}`);
      return 1;
    }
    return 0;
  }

  console.error(
    'Usage: cairn eval <audit|list|cases|run|baseline capture|baseline list|compare|evidence|intake|report|verify|--help> [flags]',
  );
  return 2;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main();
}
