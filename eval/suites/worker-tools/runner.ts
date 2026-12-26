import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { EvalChainTraceSummary } from '../../harness/trace-invariants.js';
import { loadWorkerToolSuite } from './cases.js';
import { gradeWorkerToolCase, summarizeWorkerToolSuite } from './grader.js';
import { createRealCliDriverSession, DEFAULT_REAL_CLI_MODEL } from './real-cli-driver.js';
import {
  cleanupTempSandbox,
  createSandboxExecutor,
  createTempSandbox,
  materializeWorkspace,
  snapshotWorkspace,
} from './sandbox.js';
import {
  WORKER_TOOL_MODES,
  type WorkerToolCallRecord,
  type WorkerToolCase,
  type WorkerToolMode,
  type WorkerToolName,
  type WorkerToolSplit,
  type WorkerToolSuiteSummary,
  type WorkerToolTrialGrade,
} from './schema.js';

export const DEFAULT_FALLBACK_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';

export type SplitFilter = WorkerToolSplit | 'all';

export interface WorkerToolDriverContext {
  testCase: WorkerToolCase;
  sandboxRoot: string;
  repeatIndex: number;
  callTool: (name: WorkerToolName, args: Record<string, unknown>) => WorkerToolCallRecord;
}

export interface WorkerToolDriverResult {
  finalResponse: string;
  toolCalls: WorkerToolCallRecord[];
  actualModel?: string;
  cairnTaskId?: string;
  infraError?: string;
  durationMs?: number;
  chainTrace?: EvalChainTraceSummary;
}

export type WorkerToolDriver = (ctx: WorkerToolDriverContext) => Promise<WorkerToolDriverResult>;

export function selectWorkerToolCases(
  cases: readonly WorkerToolCase[],
  opts: { dimension?: string | null; split?: SplitFilter; ids?: readonly string[] | null },
): WorkerToolCase[] {
  const idSet = opts.ids && opts.ids.length > 0 ? new Set(opts.ids) : null;
  return cases.filter((c) => {
    if (opts.dimension && c.dimension !== opts.dimension) return false;
    if (opts.split && opts.split !== 'all' && c.split !== opts.split) return false;
    if (idSet && !idSet.has(c.id)) return false;
    return true;
  });
}

export function parseWorkerToolMode(raw: string | undefined): WorkerToolMode {
  if (raw === undefined || raw === 'real-cli') return 'real-cli';
  throw new Error(
    `Invalid --mode value: ${String(raw)} (only ${WORKER_TOOL_MODES.join('|')} is supported; non-CLI modes are retired)`,
  );
}

export async function runWorkerToolTrial(
  testCase: WorkerToolCase,
  driver: WorkerToolDriver,
  repeatIndex = 0,
): Promise<{ grade: WorkerToolTrialGrade; sandboxRoot: string }> {
  const sandboxRoot = createTempSandbox();
  try {
    materializeWorkspace(sandboxRoot, testCase.workspaceFiles);
    const initialSnapshot = snapshotWorkspace(sandboxRoot);
    const executor = createSandboxExecutor(sandboxRoot, testCase.scriptedResponses);
    const recordedCalls: WorkerToolCallRecord[] = [];

    const result = await driver({
      testCase,
      sandboxRoot,
      repeatIndex,
      callTool(name, args) {
        const rec = executor.execute(name, args);
        recordedCalls.push(rec);
        return rec;
      },
    });
    const finalSnapshot = snapshotWorkspace(sandboxRoot);
    const toolCalls = result.toolCalls.length > 0 ? result.toolCalls : recordedCalls;
    const grade = gradeWorkerToolCase(
      testCase,
      {
        finalResponse: result.finalResponse,
        toolCalls,
        repeatIndex,
        ...(result.actualModel !== undefined ? { actualModel: result.actualModel } : {}),
        ...(result.cairnTaskId !== undefined ? { cairnTaskId: result.cairnTaskId } : {}),
        ...(result.infraError !== undefined ? { infraError: result.infraError } : {}),
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
        ...(result.chainTrace !== undefined ? { chainTrace: result.chainTrace } : {}),
      },
      initialSnapshot,
      finalSnapshot,
    );
    return { grade, sandboxRoot };
  } finally {
    cleanupTempSandbox(sandboxRoot);
  }
}

export async function runWorkerToolSuite(opts: {
  cases: readonly WorkerToolCase[];
  driver: WorkerToolDriver;
  repeats?: number;
  k?: number;
}): Promise<WorkerToolSuiteSummary> {
  const repeats = Math.max(1, opts.repeats ?? 1);
  const k = Math.max(1, opts.k ?? repeats);
  const grades: WorkerToolTrialGrade[] = [];
  for (const testCase of opts.cases) {
    for (let r = 0; r < repeats; r += 1) {
      const { grade } = await runWorkerToolTrial(testCase, opts.driver, r);
      grades.push(grade);
    }
  }
  return summarizeWorkerToolSuite(grades, k);
}

function parseSplitArg(raw: string | undefined): SplitFilter {
  if (raw === 'dev' || raw === 'holdout' || raw === 'all') return raw;
  throw new Error(`Invalid --split value: ${String(raw)} (expected dev|holdout|all)`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let mode: WorkerToolMode = 'real-cli';
  let model = process.env.CAIRN_EVAL_MODEL ?? DEFAULT_REAL_CLI_MODEL;
  let dimension: string | null = null;
  let split: SplitFilter = 'all';
  let ids: string[] | null = null;
  let repeats = 1;
  let k: number | undefined;
  let timeoutMs: number | undefined;
  let outPath: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--mode' && args[i + 1]) mode = parseWorkerToolMode(args[++i]);
    else if (args[i] === '--model' && args[i + 1]) model = args[++i] ?? model;
    else if (args[i] === '--dimension' && args[i + 1]) dimension = args[++i] ?? null;
    else if (args[i] === '--split' && args[i + 1]) split = parseSplitArg(args[++i]);
    else if (args[i] === '--ids' && args[i + 1]) {
      ids = (args[++i] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (args[i] === '--repeats' && args[i + 1]) repeats = Math.max(1, Number(args[++i]));
    else if (args[i] === '--k' && args[i + 1]) k = Math.max(1, Number(args[++i]));
    else if (args[i] === '--timeout-ms' && args[i + 1]) timeoutMs = Number(args[++i]);
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
  }

  const suite = loadWorkerToolSuite();
  const selected = selectWorkerToolCases(suite.cases, { dimension, split, ids });

  const session = await createRealCliDriverSession({
    model,
    ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? { timeoutMs }
      : {}),
  });
  let suiteSummary: WorkerToolSuiteSummary;
  try {
    suiteSummary = await runWorkerToolSuite({
      cases: selected,
      driver: session.runTrial,
      repeats,
      k: k ?? repeats,
    });
  } finally {
    await session.close();
  }

  const summary = {
    mode,
    model,
    split,
    ...suiteSummary,
  };
  if (outPath !== null) {
    writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
