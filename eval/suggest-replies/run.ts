import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderConfig } from '@cairn/shared';
import { createLightweightModels } from '../../apps/server/src/services/providers/lightweight-model.js';
import {
  compareReports,
  gradeSuggestReplyTrial,
  loadSuggestRepliesSuite,
  materializeCaseMessages,
  type SuggestRepliesReport,
  type SuggestReplyTrialResult,
  summarizeReport,
} from './grader.js';
import { requestSuggestedReplies } from './request.js';

interface CliArgs {
  provider: string;
  model: string;
  api?: ProviderConfig['api'];
  baseUrl?: string;
  reps: number;
  casesPath?: string;
  outPath?: string;
  comparePath?: string;
}

const PROVIDER_DEFAULTS: Record<string, { api: ProviderConfig['api']; baseUrl: string }> = {
  openai: { api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
};

function parseCli(argv: string[]): CliArgs {
  const out: CliArgs = {
    provider: process.env.CAIRN_EVAL_PROVIDER ?? 'openai-codex',
    model: process.env.CAIRN_EVAL_MODEL ?? 'gpt-5.6-terra',
    reps: 1,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--provider' && next) {
      out.provider = next;
      i++;
    } else if (arg === '--model' && next) {
      out.model = next;
      i++;
    } else if (arg === '--api' && next) {
      out.api = next as ProviderConfig['api'];
      i++;
    } else if (arg === '--base-url' && next) {
      out.baseUrl = next;
      i++;
    } else if (arg === '--reps' && next) {
      const parsed = Number(next);
      if (Number.isInteger(parsed) && parsed > 0) out.reps = parsed;
      i++;
    } else if (arg === '--cases' && next) {
      out.casesPath = next;
      i++;
    } else if (arg === '--out' && next) {
      out.outPath = next;
      i++;
    } else if (arg === '--compare' && next) {
      out.comparePath = next;
      i++;
    }
  }
  return out;
}

function resolveApiKey(providerId: string): string {
  const fromEnv = process.env.CAIRN_EVAL_API_KEY ?? process.env.OPENAI_API_KEY;
  if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim();

  if (providerId === 'openai-codex') {
    const codexAuthPath = join(homedir(), '.codex', 'auth.json');
    const parsed = JSON.parse(readFileSync(codexAuthPath, 'utf8')) as {
      tokens?: { access_token?: string };
    };
    const token = parsed.tokens?.access_token;
    if (token && token.trim() !== '') return token.trim();
  }
  throw new Error(`No API key or auth credential found for provider "${providerId}"`);
}

async function runSuite(cli: CliArgs): Promise<{ report: SuggestRepliesReport; exitCode: number }> {
  const suite = loadSuggestRepliesSuite(cli.casesPath ? resolve(cli.casesPath) : undefined);
  const apiKey = resolveApiKey(cli.provider);
  const defaults = PROVIDER_DEFAULTS[cli.provider];
  const api = cli.api ?? defaults?.api;
  const baseUrl = cli.baseUrl ?? defaults?.baseUrl;
  if (cli.provider !== 'openai-codex' && (api === undefined || baseUrl === undefined)) {
    throw new Error(`Provider "${cli.provider}" requires --api and --base-url when not built-in`);
  }
  const lightweight = createLightweightModels();
  lightweight.useProvider(
    {
      kind: 'http',
      providerId: cli.provider,
      ...(api !== undefined ? { api } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      models: [{ id: cli.model, name: cli.model }],
    },
    () => apiKey,
  );
  if (lightweight.models.getModel(cli.provider, cli.model) === undefined) {
    throw new Error(`Model "${cli.provider}/${cli.model}" failed to register`);
  }

  const trials: SuggestReplyTrialResult[] = [];
  for (const testCase of suite.cases) {
    const messages = materializeCaseMessages(testCase);
    for (let repeatIndex = 0; repeatIndex < cli.reps; repeatIndex++) {
      const started = performance.now();
      let replies: string[] = [];
      let errorMessage: string | undefined;
      try {
        const res = await requestSuggestedReplies(
          lightweight.models,
          { provider: cli.provider, modelId: cli.model },
          messages,
        );
        if (res === null) {
          errorMessage = 'requestSuggestedReplies returned null';
        } else {
          replies = res.replies;
        }
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
      }
      const latencyMs = Math.round(performance.now() - started);
      const graded = gradeSuggestReplyTrial(
        testCase,
        {
          caseId: testCase.id,
          repeatIndex,
          provider: cli.provider,
          model: cli.model,
          latencyMs,
          replies,
          ...(errorMessage !== undefined ? { errorMessage } : {}),
        },
        { deadlineMs: suite.deadlineMs, maxReplyChars: suite.maxReplyChars },
      );
      trials.push(graded);
      const status = graded.passed ? 'PASS' : 'FAIL';
      const detail = graded.failures.length > 0 ? ` [${graded.failures.join('; ')}]` : '';
      console.log(
        `[${status}] ${testCase.id}#${repeatIndex + 1} (${latencyMs}ms) ${JSON.stringify(graded.replies)}${detail}`,
      );
    }
  }

  const report: SuggestRepliesReport = {
    suiteVersion: suite.version,
    provider: cli.provider,
    model: cli.model,
    ranAt: new Date().toISOString(),
    summary: summarizeReport(suite, trials),
    trials,
  };

  console.log('\n=== Suggest-Replies Eval Summary ===');
  console.log(JSON.stringify(report.summary, null, 2));

  if (cli.outPath) {
    const resolvedOut = resolve(cli.outPath);
    mkdirSync(dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, JSON.stringify(report, null, 2));
    console.log(`Saved report to ${resolvedOut}`);
  }

  let exitCode = report.summary.passedTrials === report.summary.totalTrials ? 0 : 1;
  if (cli.comparePath) {
    const baseReport = JSON.parse(
      readFileSync(resolve(cli.comparePath), 'utf8'),
    ) as SuggestRepliesReport;
    const diff = compareReports(baseReport, report);
    console.log('\n=== Baseline Comparison ===');
    console.log(JSON.stringify(diff, null, 2));
    if (diff.verdict === 'REGRESSION') exitCode = 1;
  }

  return { report, exitCode };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const cli = parseCli(process.argv.slice(2));
  const { exitCode } = await runSuite(cli);
  process.exit(exitCode);
}
