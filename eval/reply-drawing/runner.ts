import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPLY_UI_VS_HTML_PROMPT } from '@cairn/shared';
import { setCoordinatorWake } from '../../apps/server/src/services/coordinator/coordinator-context.js';
import { runBehaviorCase, startShimBridge } from '../behavior/runner.js';
import { type BehaviorCase, behaviorCaseSchema } from '../behavior/schema.js';
import { withHtmlGateBrowser } from '../html-gate/verify-html.js';
import { DRAWING_CASES, type DrawingCase } from './cases.js';
import { type DrawingGrade, gradeReply } from './grade.js';
import { modelTurn } from './model.js';

export interface DrawingTrial extends Partial<DrawingGrade> {
  readonly id: string;
  readonly repeat: number;
  readonly seconds: number;
  readonly tools: readonly string[];
  readonly reply: string;
  readonly problem?: string;
}

export interface DrawingReport {
  readonly model: string;
  readonly prompt: string;
  readonly drewWhenWanted: string;
  readonly textWhenWanted: string;
  readonly soundDrawings: string;
  readonly notMeasured: number;
  readonly trials: readonly DrawingTrial[];
}

const asBehavior = (testCase: DrawingCase): BehaviorCase =>
  behaviorCaseSchema.parse({
    id: testCase.id,
    split: 'dev',
    pillar: 'clarify',
    polarity: testCase.expect === 'drawing' ? 'positive' : 'negative',
    title: testCase.id,
    description: testCase.id,
    userPrompt: testCase.prompt,
    expect: {},
  });

export function summarize(
  model: string,
  prompt: string,
  trials: readonly DrawingTrial[],
): DrawingReport {
  const measured = trials.filter((trial) => trial.choice !== undefined);
  const wanted = new Map(DRAWING_CASES.map((c) => [c.id, c.expect]));
  const share = (of: readonly DrawingTrial[], good: (trial: DrawingTrial) => boolean) =>
    `${of.filter(good).length}/${of.length}`;
  return {
    model,
    prompt,
    drewWhenWanted: share(
      measured.filter((t) => wanted.get(t.id) === 'drawing'),
      (t) => t.drew === true,
    ),
    textWhenWanted: share(
      measured.filter((t) => wanted.get(t.id) === 'text'),
      (t) => t.drew === false,
    ),
    soundDrawings: share(
      measured.filter((t) => t.drew === true),
      (t) => t.faults?.length === 0,
    ),
    notMeasured: trials.length - measured.length,
    trials,
  };
}

export async function runDrawingSuite(options: {
  readonly model: string;
  readonly out: string;
  readonly repeats?: number;
  readonly concurrency?: number;
  readonly ids?: readonly string[];
  readonly promptFile?: string;
}): Promise<DrawingReport> {
  const candidate =
    options.promptFile === undefined
      ? REPLY_UI_VS_HTML_PROMPT
      : readFileSync(options.promptFile, 'utf8').trim();
  const rewrite = (system: string) => {
    if (!system.includes(REPLY_UI_VS_HTML_PROMPT))
      throw new Error('the server did not send the drawing prompt');
    return system.replace(REPLY_UI_VS_HTML_PROMPT, () => candidate);
  };
  const cases = DRAWING_CASES.filter((c) => options.ids?.includes(c.id) ?? true);
  const jobs = Array.from({ length: options.repeats ?? 3 }, (_, repeat) =>
    cases.map((testCase) => ({ testCase, repeat })),
  ).flat();
  const dir = mkdtempSync(join(tmpdir(), 'reply-drawing-'));
  const bridge = await startShimBridge(dir, [options.model], modelTurn(options.model, rewrite));
  mkdirSync(options.out, { recursive: true });
  setCoordinatorWake(() => {});
  try {
    const trials = await withHtmlGateBrowser(process.cwd(), async (browser) => {
      const done: DrawingTrial[] = [];
      const next = async (): Promise<void> => {
        const job = jobs.shift();
        if (job === undefined) return;
        const { testCase, repeat } = job;
        const seen = await runBehaviorCase(
          asBehavior(testCase),
          bridge.openCase(),
          options.model,
          false,
        );
        const reply = seen.replyTexts.join('\n\n');
        const name = `${testCase.id}.${repeat + 1}`;
        const problem = seen.incompleteReason ?? (reply === '' ? 'no reply' : undefined);
        const grade =
          problem === undefined
            ? await gradeReply(testCase, reply, browser, join(options.out, name))
            : {};
        const trial: DrawingTrial = {
          id: testCase.id,
          repeat: repeat + 1,
          seconds: Math.round(seen.wallMs / 1000),
          tools: seen.toolCalls.map((call) => call.name),
          reply,
          ...grade,
          ...(problem !== undefined ? { problem } : {}),
        };
        done.push(trial);
        writeFileSync(join(options.out, `${name}.md`), reply);
        console.log(
          `${trial.choice ?? 'not-measured'} ${name} ${trial.seconds}s ${(trial.faults ?? [problem]).join(' | ')}`,
        );
        return next();
      };
      await Promise.all(Array.from({ length: options.concurrency ?? 4 }, () => next()));
      return done.sort((a, b) => a.id.localeCompare(b.id) || a.repeat - b.repeat);
    });
    const report = summarize(options.model, options.promptFile ?? 'current', trials);
    writeFileSync(join(options.out, 'report.json'), JSON.stringify(report, null, 2));
    return report;
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flag = (name: string) => {
    const at = process.argv.indexOf(`--${name}`);
    return at < 0 ? undefined : process.argv[at + 1];
  };
  const promptFile = flag('prompt-file');
  const ids = flag('ids')?.split(',');
  const { trials: _, ...summary } = await runDrawingSuite({
    model: flag('model') ?? 'claude/claude-opus-5-6',
    out: resolve(flag('out') ?? join(tmpdir(), 'reply-drawing-eval')),
    repeats: Number(flag('repeats') ?? '3'),
    concurrency: Number(flag('concurrency') ?? '4'),
    ...(ids !== undefined ? { ids } : {}),
    ...(promptFile !== undefined ? { promptFile } : {}),
  });
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}
