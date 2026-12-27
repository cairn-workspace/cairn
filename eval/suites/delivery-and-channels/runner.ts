import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setCoordinatorWake } from '../../../apps/server/src/services/coordinator/coordinator-context.js';
import { isDoubaoModelSpec } from '../../harness/cli-model.js';
import { gradeBehaviorTrial } from '../coordinator/grader.js';
import { runBehaviorCase, startShimBridge } from '../coordinator/runner.js';
import { type DeliveryChannelSuite, deliveryChannelSuiteSchema } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CASES_PATH = join(HERE, 'cases.json');
const DEFAULT_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';

export function loadDeliveryChannelSuite(path = DEFAULT_CASES_PATH): DeliveryChannelSuite {
  return deliveryChannelSuiteSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export async function runDeliveryAndChannelsSuite(opts: {
  model: string;
  fallbackModel?: string;
  split?: 'dev' | 'holdout' | 'all';
  ids?: readonly string[];
  repeats?: number;
  concurrency?: number;
  outPath?: string;
}) {
  const suite = loadDeliveryChannelSuite();
  const split = opts.split ?? 'all';
  const selected = suite.cases.filter(
    (c) => (split === 'all' || c.split === split) && (opts.ids ? opts.ids.includes(c.id) : true),
  );
  const repeats = opts.repeats ?? 1;
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const models = [
    opts.model,
    ...(opts.fallbackModel && opts.fallbackModel !== 'none' && opts.fallbackModel !== opts.model
      ? [opts.fallbackModel]
      : []),
  ];
  const useDirectAcp = isDoubaoModelSpec(opts.model);
  const shimDir = useDirectAcp ? '' : mkdtempSync(join(tmpdir(), 'delivery-channels-shim-'));
  const bridge = useDirectAcp ? null : await startShimBridge(shimDir, models);
  setCoordinatorWake(() => {});

  const jobs = Array.from({ length: repeats }, (_, repeatIndex) =>
    selected.map((testCase) => ({ testCase, repeatIndex })),
  ).flat();
  const results: Array<{
    caseId: string;
    split: string;
    dimension: string;
    passed: boolean;
    infraError: boolean;
    reasons: string[];
    wallMs: number;
    chainTrace?: unknown;
  }> = [];

  try {
    const worker = async () => {
      for (;;) {
        const job = jobs.shift();
        if (!job) return;
        const obs = await runBehaviorCase(
          job.testCase,
          bridge ? bridge.openCase() : null,
          opts.model,
          false,
        );
        const trial = gradeBehaviorTrial(job.testCase, obs, job.repeatIndex);
        results.push({
          caseId: repeats > 1 ? `${job.testCase.id}#${job.repeatIndex + 1}` : job.testCase.id,
          split: job.testCase.split,
          dimension: job.testCase.deliveryDimension,
          passed: !trial.incomplete && trial.passed,
          infraError: trial.incomplete,
          reasons: [...trial.failures],
          wallMs: trial.wallMs,
          ...(trial.chainTrace !== undefined ? { chainTrace: trial.chainTrace } : {}),
        });
        console.log(
          `[${trial.incomplete ? 'INFRA_ERROR' : trial.passed ? 'PASS' : 'FAIL'}] ${job.testCase.id}#${job.repeatIndex + 1} (${trial.wallMs}ms) ${trial.failures.join('; ')}`,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length || 1) }, worker));
  } finally {
    await bridge?.close();
    if (shimDir) rmSync(shimDir, { recursive: true, force: true });
  }

  const output = {
    model: opts.model,
    results: results.sort((a, b) => a.caseId.localeCompare(b.caseId)),
  };
  if (opts.outPath) {
    const dest = resolve(opts.outPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(output, null, 2)}\n`);
  }
  return output;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const flag = (name: string) => {
    const at = process.argv.indexOf(`--${name}`);
    return at < 0 ? undefined : process.argv[at + 1];
  };
  const rawSplit = flag('split');
  const split: 'dev' | 'holdout' | 'all' =
    rawSplit === 'dev' || rawSplit === 'holdout' ? rawSplit : 'all';
  const ids = flag('ids')?.split(',').filter(Boolean);
  const repeatsRaw = Number(flag('repeats') ?? '1');
  const concurrencyRaw = Number(flag('concurrency') ?? '2');
  const report = await runDeliveryAndChannelsSuite({
    model: flag('model') ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_MODEL,
    fallbackModel: flag('fallback-model') ?? process.env.CAIRN_EVAL_FALLBACK_MODEL,
    split,
    ...(ids && ids.length > 0 ? { ids } : {}),
    repeats: Number.isInteger(repeatsRaw) && repeatsRaw > 0 ? repeatsRaw : 1,
    concurrency: Number.isInteger(concurrencyRaw) && concurrencyRaw > 0 ? concurrencyRaw : 2,
    ...(flag('out') ? { outPath: flag('out') } : {}),
  });
  const scored = report.results.filter((r) => !r.infraError);
  process.exit(scored.length === 0 ? 1 : scored.every((r) => r.passed) ? 0 : 1);
}
