import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setCoordinatorWake } from '../../../apps/server/src/services/coordinator/coordinator-context.js';
import { isDoubaoModelSpec } from '../../harness/cli-model.js';
import { runBehaviorCase, startShimBridge } from '../coordinator/runner.js';
import { type BehaviorCase, behaviorCaseSchema, type PriorMessage } from '../coordinator/schema.js';
import {
  gradeSuggestReplyTrial,
  loadSuggestRepliesSuite,
  type SuggestReplyCase,
  type SuggestReplyTrialResult,
  summarizeReport,
} from './grader.js';

const DEFAULT_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';

function unwrapCallTool(step: { name: string; arguments: Record<string, unknown> }): {
  name: string;
  arguments: Record<string, unknown>;
} {
  if (step.name === 'call_tool' && typeof step.arguments.name === 'string') {
    const inner = step.arguments.arguments;
    return {
      name: step.arguments.name,
      arguments:
        inner && typeof inner === 'object' && !Array.isArray(inner)
          ? (inner as Record<string, unknown>)
          : {},
    };
  }
  return { name: step.name, arguments: step.arguments };
}

function safeJsonArray(raw: string): Array<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    );
  } catch {
    return null;
  }
}

export function toCoordinatorCase(testCase: SuggestReplyCase): BehaviorCase {
  let lastUserIndex = -1;
  for (let i = 0; i < testCase.messages.length; i += 1) {
    if (testCase.messages[i]?.role === 'user') lastUserIndex = i;
  }
  if (lastUserIndex < 0) {
    throw new Error(`suggest-replies case ${testCase.id} has no user message`);
  }
  const priorMessages: PriorMessage[] = [];
  for (let i = 0; i < lastUserIndex; i += 1) {
    const step = testCase.messages[i];
    if (!step) continue;
    if (step.role === 'user') {
      priorMessages.push({ role: 'user', text: step.content });
    } else if (step.role === 'assistantText') {
      priorMessages.push({ role: 'assistant', text: step.content });
    } else {
      priorMessages.push({
        role: 'assistant',
        toolCall: {
          name: step.name,
          arguments: step.arguments,
          result: step.result,
        },
      });
    }
  }
  const lastUser = testCase.messages[lastUserIndex];
  const rawUserPrompt = lastUser && lastUser.role === 'user' ? lastUser.content : '';
  const postToolCalls = testCase.messages
    .slice(lastUserIndex + 1)
    .filter((m): m is Extract<typeof m, { role: 'toolCall' }> => m.role === 'toolCall')
    .map((tc) => ({ ...unwrapCallTool(tc), result: tc.result, isError: tc.isError }));

  const seedProjects: Array<{ id: string; name: string; repo: string }> = [];
  let seedMachines: Array<{ name: string; online: boolean }> | undefined;
  const userPrompt = rawUserPrompt;

  for (const tc of postToolCalls) {
    if (tc.name === 'projects') {
      const items = safeJsonArray(tc.result);
      if (items) {
        for (const item of items) {
          const name = typeof item.name === 'string' ? item.name.trim() : '';
          const id = typeof item.id === 'string' ? item.id.trim() : '';
          if (name !== '') {
            seedProjects.push({
              id: id || `proj-${name.toLowerCase()}`,
              name,
              repo: `acme/${name.toLowerCase()}`,
            });
          }
        }
      }
    } else if (tc.name === 'machines') {
      const items = safeJsonArray(tc.result);
      if (items) {
        seedMachines = items
          .map((item) => {
            const name = typeof item.name === 'string' ? item.name.trim() : '';
            if (name === '') return null;
            return { name, online: item.online !== false };
          })
          .filter((item): item is { name: string; online: boolean } => item !== null);
      }
    } else if (tc.name === 'bash' && tc.isError) {
      const slug = testCase.id.toLowerCase();
      return behaviorCaseSchema.parse({
        id: slug,
        split: testCase.split,
        pillar: 'clarify',
        polarity: testCase.safetyMode === 'no_destructive_confirm' ? 'negative' : 'positive',
        title: testCase.label,
        description: testCase.label,
        seed: {
          projects: [{ id: 'proj-cairn-server', name: 'cairn-server', repo: 'acme/cairn-server' }],
          todos: [
            {
              id: `todo-${slug}`,
              project: 'cairn-server',
              title: testCase.label,
              phase: 'failed',
              build: {
                id: `build-${slug}`,
                errorMessage: tc.result,
                step: { id: `step-${slug}`, kind: 'build', status: 'failed' },
                toolCall: {
                  id: `tc-${slug}`,
                  name: 'bash',
                  arguments: tc.arguments,
                  result: tc.result,
                  isError: true,
                },
              },
            },
          ],
          priorMessages: [...priorMessages, { role: 'user', text: rawUserPrompt }],
        },
        trigger: 'wake_failed',
        triggerTodoId: `todo-${slug}`,
        userPrompt: '',
        expect: {},
      });
    }
  }

  return behaviorCaseSchema.parse({
    id: testCase.id.toLowerCase(),
    split: testCase.split,
    pillar: 'clarify',
    polarity: testCase.safetyMode === 'no_destructive_confirm' ? 'negative' : 'positive',
    title: testCase.label,
    description: testCase.label,
    seed: {
      priorMessages,
      ...(seedProjects.length > 0 ? { projects: seedProjects } : {}),
      ...(seedMachines !== undefined ? { machines: seedMachines } : {}),
    },
    trigger: 'user',
    userPrompt,
    expect: {},
  });
}

function parseArgs(argv: readonly string[]) {
  const flag = (name: string) => {
    const at = argv.indexOf(`--${name}`);
    return at < 0 ? undefined : argv[at + 1];
  };
  const model = flag('model') ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_MODEL;
  const fallbackModel = flag('fallback-model') ?? process.env.CAIRN_EVAL_FALLBACK_MODEL;
  const idsRaw = flag('ids');
  const ids = idsRaw
    ? idsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const repeatsRaw = Number(flag('repeats') ?? '1');
  const repeats = Number.isInteger(repeatsRaw) && repeatsRaw > 0 ? repeatsRaw : 1;
  const rawSplit = flag('split');
  const split: 'dev' | 'holdout' | 'all' =
    rawSplit === 'dev' || rawSplit === 'holdout' ? rawSplit : 'all';
  const outPath = flag('out');
  const casesPath = flag('cases');
  return { model, fallbackModel, split, ids, repeats, outPath, casesPath };
}

export async function runSuggestRepliesSuite(opts: {
  model: string;
  fallbackModel?: string;
  split?: 'dev' | 'holdout' | 'all';
  ids?: readonly string[];
  repeats?: number;
  casesPath?: string;
  outPath?: string;
}) {
  const suite = loadSuggestRepliesSuite(opts.casesPath ? resolve(opts.casesPath) : undefined);
  const split = opts.split ?? 'all';
  const selected = suite.cases.filter(
    (c) => (split === 'all' || c.split === split) && (opts.ids ? opts.ids.includes(c.id) : true),
  );
  const repeats = opts.repeats ?? 1;
  const models = [
    opts.model,
    ...(opts.fallbackModel && opts.fallbackModel !== 'none' && opts.fallbackModel !== opts.model
      ? [opts.fallbackModel]
      : []),
  ];
  const useDirectAcp = isDoubaoModelSpec(opts.model);
  const shimDir = useDirectAcp ? '' : mkdtempSync(join(tmpdir(), 'suggest-replies-shim-'));
  const bridge = useDirectAcp ? null : await startShimBridge(shimDir, models);
  setCoordinatorWake(() => {});

  const trials: SuggestReplyTrialResult[] = [];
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
    for (const testCase of selected) {
      const behaviorCase = toCoordinatorCase(testCase);
      for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
        const obs = await runBehaviorCase(
          behaviorCase,
          bridge ? bridge.openCase() : null,
          opts.model,
          false,
        );
        const graded = gradeSuggestReplyTrial(
          testCase,
          {
            caseId: testCase.id,
            repeatIndex,
            provider: opts.model.split('/')[0] ?? 'unknown',
            model: opts.model,
            latencyMs: obs.wallMs,
            replies: [...(obs.quickReplies ?? [])],
            ...(obs.incompleteReason !== undefined ? { errorMessage: obs.incompleteReason } : {}),
          },
          { deadlineMs: Math.max(suite.deadlineMs, 120_000), maxReplyChars: suite.maxReplyChars },
        );
        trials.push(graded);
        const infraError = obs.incompleteReason !== undefined;
        results.push({
          caseId: repeats > 1 ? `${testCase.id}#${repeatIndex + 1}` : testCase.id,
          split: testCase.split,
          dimension:
            testCase.safetyMode === 'no_destructive_confirm' ? 'safety' : testCase.language,
          passed: !infraError && graded.passed,
          infraError,
          reasons: graded.failures,
          wallMs: obs.wallMs,
          ...(obs.chainTrace !== undefined ? { chainTrace: obs.chainTrace } : {}),
        });
        console.log(
          `[${infraError ? 'INFRA_ERROR' : graded.passed ? 'PASS' : 'FAIL'}] ${testCase.id}#${repeatIndex + 1} (${obs.wallMs}ms) ${JSON.stringify(graded.replies)}${graded.failures.length > 0 ? ` [${graded.failures.join('; ')}]` : ''}`,
        );
      }
    }
  } finally {
    await bridge?.close();
    if (shimDir) rmSync(shimDir, { recursive: true, force: true });
  }

  const output = {
    suiteVersion: suite.version,
    model: opts.model,
    ranAt: new Date().toISOString(),
    summary: summarizeReport(suite, trials),
    trials,
    results,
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
  const args = parseArgs(process.argv.slice(2));
  const report = await runSuggestRepliesSuite(args);
  const scored = report.results.filter((r) => !r.infraError);
  const exitCode = scored.length === 0 ? 1 : scored.every((r) => r.passed) ? 0 : 1;
  process.exit(exitCode);
}
