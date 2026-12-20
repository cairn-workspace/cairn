import { assignedModels, classifyTrial, type TrialOutcome } from './classify.js';
import {
  askCoordinator,
  canaryProbeForRun,
  HarnessInfraError,
  openStack,
  priceCalls,
  readCredential,
  redact,
  runCanary,
  runResultSchema,
} from './harness.js';
import { assertWeeklyBudgetOpen } from './run.js';

const REQUEST = '你好，请只回复一个数字：1+1 等于几？';

async function main(): Promise<number> {
  const startedAt = new Date().toISOString();
  let apiKey = '';
  try {
    apiKey = readCredential();
    assertWeeklyBudgetOpen();
    const canary = await runCanary({ probe: canaryProbeForRun(apiKey) }, startedAt);
    if (canary !== null) {
      console.log(JSON.stringify(runResultSchema.parse(canary)));
      return 2;
    }
    const coordinatorModel = assignedModels().coordinator;
    const stack = await openStack({ apiKey });
    let reply: Awaited<ReturnType<typeof askCoordinator>>;
    let calls: Awaited<ReturnType<typeof stack.tap.calls>>;
    try {
      reply = await askCoordinator(stack, REQUEST);
      calls = await stack.tap.calls();
    } finally {
      await stack.close();
    }
    const failedChecks: string[] = [];
    if (!/2|二/.test(reply.text)) failedChecks.push('wrong-answer');
    if (reply.usageModels.length === 0) failedChecks.push('no-usage-row');
    if (reply.usageModels.some((m) => !m.endsWith(coordinatorModel)))
      failedChecks.push('server-recorded-other-model');
    if (calls.length === 0) failedChecks.push('no-provider-call');
    const verdict = classifyTrial({ checksPassed: failedChecks.length === 0, calls });
    const trial: TrialOutcome = {
      class: verdict.class,
      reason: verdict.reason,
      failedChecks,
      models: [...new Set(calls.map((c) => c.model ?? 'unknown'))],
      costUsd: priceCalls(calls),
    };
    const result = runResultSchema.parse({
      schema: 'self-use-run/1',
      status: 'complete',
      startedAt,
      scenarios: [
        {
          scenario: 'smoke',
          verdict: trial.class === 'pass' ? 'pass' : 'fail',
          repetitions: [{ final: trial.class, attempts: [trial] }],
        },
      ],
    });
    console.log(
      redact(
        JSON.stringify({
          ...result,
          evidence: {
            reply: reply.text,
            serverUsageModels: reply.usageModels,
            providerCalls: calls.map((c) => ({
              model: c.model,
              origin: c.origin,
              status: c.status,
              input: c.inputTokens,
              output: c.outputTokens,
              cacheRead: c.cacheReadTokens,
            })),
            costUsd: trial.costUsd,
          },
        }),
        apiKey,
      ),
    );
    return trial.class === 'pass' ? 0 : 1;
  } catch (error) {
    if (error instanceof HarnessInfraError) {
      console.log(JSON.stringify({ status: error.infraClass, message: error.message }));
      return 2;
    }
    console.error(
      redact(error instanceof Error ? (error.stack ?? error.message) : String(error), apiKey),
    );
    return 1;
  }
}

process.exitCode = await main();
