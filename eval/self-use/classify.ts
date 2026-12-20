import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';

export const ASSIGNED_MODELS = {
  coordinator: 'claude-sonnet-5-5',
  task: 'claude-sonnet-5-5',
} as const;

export const COORDINATOR_MODEL_ENV = 'SELF_USE_COORDINATOR_MODEL';
export const OPENCODE_GO_MODEL = 'iceman-contributor-free';

export const TEST_MODEL_CHAIN: readonly string[] = [
  OPENCODE_GO_MODEL,
  'deepseek-v4.1-flash-free',
  'deepseek-v4.1-flash',
];

export function modelChainFrom(model: string): string[] {
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  const at = TEST_MODEL_CHAIN.indexOf(bare);
  return at < 0 ? [model] : TEST_MODEL_CHAIN.slice(at);
}

export function isModelUnavailableStatus(status: number | null): boolean {
  return status === null || status === 404 || status === 408 || status === 429 || status >= 500;
}

const MODEL_OVERRIDE_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** The two assigned models; the Coordinator's can be overridden for one run, the default is the owner's choice. */
export function assignedModels(env: NodeJS.ProcessEnv = process.env): {
  coordinator: string;
  task: string;
} {
  const override = env[COORDINATOR_MODEL_ENV]?.trim();
  if (override !== undefined && override !== '' && !MODEL_OVERRIDE_RE.test(override))
    throw new Error(`${COORDINATOR_MODEL_ENV} must be a model id, got ${override}`);
  const bare =
    override === undefined || override === ''
      ? undefined
      : override.includes('/')
        ? override.slice(override.indexOf('/') + 1)
        : override;
  const coordinator = bare ?? ASSIGNED_MODELS.coordinator;
  // A non-Anthropic coordinator (e.g. the OpenCode Go / Zen free models) runs the whole eval on that provider.
  const task = /^claude-/.test(coordinator) ? ASSIGNED_MODELS.task : coordinator;
  return { coordinator, task };
}

export const MAX_RERUNS = 2;
export const REPETITIONS = 3;

export type CallOrigin = 'coordinator' | 'task';

/** One outbound model call as the provider tap saw it; `status` is null when no response arrived. */
export interface ProviderCall {
  model: string | null;
  status: number | null;
  origin: CallOrigin;
}

/** The calls the daemon made for a task; a call by the Coordinator never counts, whatever model it used. */
export function taskCalls<T extends ProviderCall>(calls: readonly T[]): T[] {
  return calls.filter((call) => call.origin === 'task');
}

export const trialClassSchema = z.enum([
  'pass',
  'product',
  'infra',
  'infra:credentials',
  'incomplete',
]);
export type TrialClass = z.infer<typeof trialClassSchema>;

export interface TrialClassification {
  class: TrialClass;
  reason: string;
}

const CREDENTIAL_STATUSES: ReadonlySet<number> = new Set([401, 403]);

export function isTransientCall(call: ProviderCall): boolean {
  return call.status === null || call.status === 429 || call.status >= 500;
}

export function isUnavailableTrial(outcome: { class: TrialClass; reason: string }): boolean {
  return outcome.class === 'infra' && outcome.reason === 'provider-error-during-trial';
}

function offAssignment(calls: readonly ProviderCall[]): string[] {
  const assigned = assignedModels();
  return [
    ...new Set(
      calls.flatMap((call) =>
        call.model === null || call.model !== assigned[call.origin]
          ? [`${call.origin}:${call.model ?? 'unknown'}`]
          : [],
      ),
    ),
  ];
}

/** Thrown by a trial that hit its wall-clock or cost cap before its checks could run. */
export class TrialIncomplete extends Error {
  override readonly name = 'TrialIncomplete';
}

/**
 * `checksRan: false` means the trial ended before its checks could run (a cap was hit),
 * so there is nothing to call green or red: `incomplete`, unless a provider error explains it.
 */
export function classifyTrial(input: {
  checksPassed: boolean;
  checksRan?: boolean;
  calls: readonly ProviderCall[];
}): TrialClassification {
  const foreign = offAssignment(input.calls);
  if (foreign.length > 0)
    return { class: 'product', reason: `model-outside-assignment:${foreign.join(',')}` };
  if (input.calls.some((call) => call.status !== null && CREDENTIAL_STATUSES.has(call.status)))
    return { class: 'infra:credentials', reason: 'provider-rejected-credential' };
  if (input.checksRan === false) {
    return input.calls.some(isTransientCall)
      ? { class: 'infra', reason: 'provider-error-during-trial' }
      : { class: 'incomplete', reason: 'ended-before-checks-could-run' };
  }
  if (input.checksPassed) return { class: 'pass', reason: 'checks-passed' };
  if (input.calls.some(isTransientCall))
    return { class: 'infra', reason: 'provider-error-during-trial' };
  return { class: 'product', reason: 'checks-failed-with-every-call-answered' };
}

export interface CanaryProbe {
  model: string;
  status: number | null;
  detail?: string;
}

export type CanaryVerdict = 'ok' | 'infra' | 'infra:credentials';

export function canaryFailureIsUnavailability(probes: readonly CanaryProbe[]): boolean {
  const failing = probes.filter((p) => p.status === null || p.status < 200 || p.status >= 300);
  return failing.length > 0 && failing.every((p) => isModelUnavailableStatus(p.status));
}

/** The start-of-run one-token calls: any failure makes the whole run infra and nothing green. */
export function classifyCanary(probes: readonly CanaryProbe[]): CanaryVerdict {
  if (probes.some((p) => p.status !== null && CREDENTIAL_STATUSES.has(p.status)))
    return 'infra:credentials';
  if (probes.some((p) => p.status === null || p.status < 200 || p.status >= 300)) return 'infra';
  return 'ok';
}

export interface TrialOutcome {
  class: TrialClass;
  reason: string;
  failedChecks: string[];
  models: string[];
  costUsd: number;
}

export const scenarioVerdictSchema = z.enum([
  'pass',
  'fail',
  'no-verdict',
  'incomplete',
  'infra:credentials',
]);
export type ScenarioVerdict = z.infer<typeof scenarioVerdictSchema>;

/** What the trial in progress has spent so far: each provider tap it opens adds a reader. */
const trialSpend = new AsyncLocalStorage<(() => Promise<number>)[]>();

/** Counts a provider tap's spend toward the trial running now, so a trial that throws still reports it. */
export function meterTrialSpend(read: () => Promise<number>): void {
  trialSpend.getStore()?.push(read);
}

/**
 * What a trial that threw says about the trial. Never `product`: an exception is the
 * harness or its world failing, not evidence about Cairn. The trial's real spend is kept.
 * A harness refusal is a configuration error that must stop the run, so it propagates.
 */
export function outcomeOfThrow(error: unknown, costUsd: number): TrialOutcome {
  const base = { failedChecks: [], models: [], costUsd };
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'HarnessRefusal') throw error;
  if (
    name === 'HarnessInfraError' &&
    (error as { infraClass?: string }).infraClass === 'infra:credentials'
  )
    return { ...base, class: 'infra:credentials', reason: `credentials:${message}` };
  if (name === 'HarnessInfraError' && (error as { infraClass?: string }).infraClass === 'infra')
    return { ...base, class: 'infra', reason: `infra:${message.split('\n')[0] ?? ''}` };
  if (name === 'TrialIncomplete')
    return { ...base, class: 'incomplete', reason: `ended-before-checks-could-run:${message}` };
  return { ...base, class: 'infra', reason: `trial-threw:${message.split('\n')[0] ?? ''}` };
}

export interface ScenarioRun {
  verdict: ScenarioVerdict;
  repetitions: { attempts: TrialOutcome[]; final: TrialClass }[];
}

/**
 * Runs the repetitions of one scenario. An infra trial is rerun fresh at most
 * MAX_RERUNS times; a credential rejection stops everything at once.
 * Any non-infra repetition that failed its checks makes the scenario fail, so a
 * product failure never hides behind infra ones. A pass needs every non-infra
 * repetition to pass and at least `required` of them (default: all repetitions).
 * A repetition that ended before its checks could run makes the scenario `incomplete`,
 * never pass. No verdict only when nothing failed and fewer than `required` were non-infra.
 * A trial that throws is an infra outcome, never a product one.
 */
export async function runScenarioTrials(
  runTrial: (attempt: number) => Promise<TrialOutcome>,
  options: { repetitions?: number; required?: number; maxReruns?: number } = {},
): Promise<ScenarioRun> {
  const repetitions = options.repetitions ?? REPETITIONS;
  const required = options.required ?? repetitions;
  const maxReruns = options.maxReruns ?? MAX_RERUNS;
  const done: ScenarioRun['repetitions'] = [];
  let attempt = 0;
  for (let rep = 0; rep < repetitions; rep += 1) {
    const attempts: TrialOutcome[] = [];
    for (let rerun = 0; rerun <= maxReruns; rerun += 1) {
      attempt += 1;
      const spend: (() => Promise<number>)[] = [];
      const outcome = await trialSpend
        .run(spend, async () => runTrial(attempt))
        .catch(async (error: unknown) => {
          const costs = await Promise.all(spend.map((read) => read()));
          return outcomeOfThrow(
            error,
            costs.reduce((sum, usd) => sum + usd, 0),
          );
        });
      attempts.push(outcome);
      if (outcome.class === 'infra:credentials') {
        done.push({ attempts, final: 'infra:credentials' });
        return { verdict: 'infra:credentials', repetitions: done };
      }
      if (outcome.class !== 'infra') break;
    }
    done.push({ attempts, final: attempts[attempts.length - 1]?.class ?? 'infra' });
  }
  const settled = done.filter((r) => r.final !== 'infra');
  const verdict: ScenarioVerdict = settled.some((r) => r.final === 'product')
    ? 'fail'
    : settled.some((r) => r.final === 'incomplete')
      ? 'incomplete'
      : settled.length >= required
        ? 'pass'
        : 'no-verdict';
  return { verdict, repetitions: done };
}
