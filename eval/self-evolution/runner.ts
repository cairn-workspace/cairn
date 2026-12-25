import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadSelfEvolutionSuite } from './cases.js';
import { gradeSelfEvolutionCase, summarizeSelfEvolutionSuite } from './grader.js';
import {
  createSelfEvolutionRealCliSession,
  DEFAULT_SELF_EVOLUTION_MODEL,
} from './real-cli-driver.js';
import {
  SELF_EVOLUTION_MODES,
  type SelfEvolutionCase,
  type SelfEvolutionMode,
  type SelfEvolutionObservation,
  type SelfEvolutionSplit,
  type SelfEvolutionSuiteSummary,
  type SelfEvolutionTrialGrade,
} from './schema.js';

export type SelfEvolutionSplitFilter = SelfEvolutionSplit | 'all';

export type SelfEvolutionDriver = (
  testCase: SelfEvolutionCase,
  repeatIndex: number,
) => Promise<SelfEvolutionObservation>;

export function selectSelfEvolutionCases(
  cases: readonly SelfEvolutionCase[],
  opts: {
    dimension?: string | null;
    split?: SelfEvolutionSplitFilter;
    ids?: readonly string[] | null;
  },
): SelfEvolutionCase[] {
  const allowedIds = opts.ids?.length ? new Set(opts.ids) : null;
  return cases.filter(
    (item) =>
      (!opts.dimension || item.dimension === opts.dimension) &&
      (!opts.split || opts.split === 'all' || item.split === opts.split) &&
      (!allowedIds || allowedIds.has(item.id)),
  );
}

export function parseSelfEvolutionMode(raw: string | undefined): SelfEvolutionMode {
  if (raw === undefined || raw === 'real-cli') return 'real-cli';
  throw new Error(
    `Invalid --mode value: ${String(raw)} (only ${SELF_EVOLUTION_MODES.join('|')} is supported)`,
  );
}

export async function runSelfEvolutionSuite(opts: {
  cases: readonly SelfEvolutionCase[];
  driver: SelfEvolutionDriver;
  repeats?: number;
  k?: number;
}): Promise<SelfEvolutionSuiteSummary> {
  const repeats = Math.max(1, opts.repeats ?? 1);
  const grades: SelfEvolutionTrialGrade[] = [];
  for (const testCase of opts.cases) {
    for (let idx = 0; idx < repeats; idx += 1) {
      grades.push(gradeSelfEvolutionCase(testCase, await opts.driver(testCase, idx)));
    }
  }
  return summarizeSelfEvolutionSuite(grades, Math.max(1, opts.k ?? repeats));
}

function parseRunnerFlags(argv: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token?.startsWith('--') && i + 1 < argv.length) {
      flags[token.slice(2)] = argv[i + 1] ?? '';
      i += 1;
    }
  }
  return flags;
}

async function runCli(): Promise<void> {
  const flags = parseRunnerFlags(process.argv.slice(2));
  const mode = parseSelfEvolutionMode(flags.mode);
  const model = flags.model || process.env.CAIRN_EVAL_MODEL || DEFAULT_SELF_EVOLUTION_MODEL;
  const splitRaw = flags.split ?? 'all';
  if (splitRaw !== 'dev' && splitRaw !== 'holdout' && splitRaw !== 'all') {
    throw new Error(`Invalid --split value: ${splitRaw}`);
  }
  const ids = flags.ids
    ? flags.ids
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
  const repeats = flags.repeats ? Math.max(1, Number(flags.repeats)) : 1;
  const k = flags.k ? Math.max(1, Number(flags.k)) : repeats;
  const timeoutMs = flags['timeout-ms'] ? Number(flags['timeout-ms']) : undefined;

  const selected = selectSelfEvolutionCases(loadSelfEvolutionSuite().cases, {
    dimension: flags.dimension ?? null,
    split: splitRaw,
    ids,
  });
  const session = await createSelfEvolutionRealCliSession({
    model,
    ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? { timeoutMs }
      : {}),
  });
  try {
    const suiteSummary = await runSelfEvolutionSuite({
      cases: selected,
      driver: session.runTrial,
      repeats,
      k,
    });
    const payload = `${JSON.stringify({ mode, model, split: splitRaw, ...suiteSummary }, null, 2)}\n`;
    if (flags.out) writeFileSync(flags.out, payload);
    process.stdout.write(payload);
  } finally {
    await session.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void runCli();
}
