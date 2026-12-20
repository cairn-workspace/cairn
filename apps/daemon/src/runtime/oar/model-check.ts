import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type OarRuntimeClient,
  type OarWorkerAdapterOptions,
  oarWorkerSessionOptions,
  openOarRuntimeSession,
} from '@cairn/oar-runtime';
import {
  type AccountVendor,
  DOUBAO_ACP_AGENT_ID,
  formatAcpWireModel,
  type HarnessRuntime,
  isHarnessRuntime,
  type MachineModelCheckResult,
  type ProviderFailure,
} from '@cairn/shared';

export const MODEL_CHECK_PROMPT = 'Reply with the single word OK.';
export const MODEL_CHECK_TIMEOUT_MS = 90_000;

const FAILURE_OF_CLASS: Readonly<Record<string, ProviderFailure>> = {
  auth: 'auth',
  quota: 'rate-limit',
  rate_limited: 'rate-limit',
  billing: 'rate-limit',
  model_unavailable: 'not-found',
  overloaded: 'upstream',
  provider: 'upstream',
  invalid_request: 'not-found',
  input_too_large: 'invalid',
  model_refused: 'invalid',
  output_schema: 'invalid',
  limit_reached: 'invalid',
};

export function modelCheckTarget(
  vendor: AccountVendor,
  model: string,
): { runtime: HarnessRuntime; model: string } | null {
  if (vendor === 'doubao') {
    return { runtime: 'acp', model: formatAcpWireModel(DOUBAO_ACP_AGENT_ID, model) };
  }
  return isHarnessRuntime(vendor) ? { runtime: vendor, model } : null;
}

export interface ModelCheckDeps {
  readonly createClient: (runtime: HarnessRuntime) => OarRuntimeClient;
  readonly resolveRuntimeEnv?: OarWorkerAdapterOptions['resolveRuntimeEnv'];
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

function failed(
  failure: ProviderFailure,
  detail: string,
  latencyMs: number | null,
): MachineModelCheckResult {
  return { status: 'failed', failure, detail: detail.slice(0, 500), latencyMs };
}

export async function checkModelOnce(
  deps: ModelCheckDeps,
  input: { vendor: AccountVendor; model: string; accountId?: string | undefined },
): Promise<MachineModelCheckResult> {
  const target = modelCheckTarget(input.vendor, input.model);
  if (target === null) return failed('invalid', `${input.vendor} runs on the server`, null);
  const now = deps.now ?? Date.now;
  const started = now();
  const elapsed = () => Math.max(0, Math.round(now() - started));
  let timedOut = false;
  let cwd: string | undefined;
  let stopWatching = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let session: Awaited<ReturnType<OarRuntimeClient['openSession']>> | undefined;
  const timeoutMs = deps.timeoutMs ?? MODEL_CHECK_TIMEOUT_MS;
  const timeoutPromise = new Promise<MachineModelCheckResult>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(failed('timeout', 'no reply in time', elapsed()));
    }, timeoutMs);
  });

  const run = (async (): Promise<MachineModelCheckResult> => {
    const client = deps.createClient(target.runtime);
    const installation = await client.probeInstallation();
    if (timedOut) return failed('timeout', 'no reply in time', elapsed());
    if (installation.kind !== 'available') {
      return failed('network', `${target.runtime} is not installed on this runner`, null);
    }
    const env =
      deps.resolveRuntimeEnv === undefined
        ? undefined
        : await deps.resolveRuntimeEnv({
            runtime: target.runtime,
            accountId: input.accountId,
            sessionId: `model-check-${started.toString(36)}`,
            runEpoch: 0,
          });
    if (timedOut) return failed('timeout', 'no reply in time', elapsed());
    const createdCwd = await mkdtemp(join(tmpdir(), 'cairn-model-check-'));
    if (timedOut) {
      await rm(createdCwd, { recursive: true, force: true }).catch(() => undefined);
      return failed('timeout', 'no reply in time', elapsed());
    }
    cwd = createdCwd;
    const opened = await openOarRuntimeSession(
      client,
      installation,
      oarWorkerSessionOptions(
        {
          cwd,
          runtime: target.runtime,
          model: target.model,
          ...(env === undefined ? {} : { env }),
        },
        undefined,
      ),
      () => undefined,
    );
    if (timedOut) {
      await opened.dispose().catch(() => undefined);
      return failed('timeout', 'no reply in time', elapsed());
    }
    session = opened;
    const ended = new Promise<MachineModelCheckResult>((resolve) => {
      stopWatching = opened.rawEvents((record) => {
        if (record.kind !== 'frame' || record.agentPath.length > 0) return;
        for (const event of record.body.events) {
          if (event.kind !== 'turn_ended') continue;
          const outcome = event.outcome;
          if (outcome.kind === 'completed') resolve({ status: 'ok', latencyMs: elapsed() });
          else if (outcome.kind === 'aborted') resolve(failed('upstream', 'aborted', elapsed()));
          else {
            const failure = FAILURE_OF_CLASS[outcome.failure] ?? 'upstream';
            resolve(failed(failure, outcome.reason ?? outcome.failure, elapsed()));
          }
        }
      });
    });
    const sent = await opened.prompt(MODEL_CHECK_PROMPT);
    if (timedOut) return failed('timeout', 'no reply in time', elapsed());
    if (sent.kind !== 'accepted') {
      return failed('upstream', `the runtime refused the prompt: ${sent.reason}`, elapsed());
    }
    return await ended;
  })();

  run.catch(() => undefined);

  try {
    return await Promise.race([run, timeoutPromise]);
  } catch (error) {
    return failed('upstream', error instanceof Error ? error.message : String(error), elapsed());
  } finally {
    clearTimeout(timer);
    stopWatching();
    await session?.dispose().catch(() => undefined);
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}
