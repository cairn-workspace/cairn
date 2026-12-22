import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { machineOarWorkerCredentialResponseSchema, PROVIDER_PRESET_DEFAULTS } from '@cairn/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  chiefMessage,
  chiefTurnUsage,
  coordinatorInput,
  machine as machineTable,
  session,
} from '../../apps/server/src/db/schema.js';
import { applyServerHttpTimeouts } from '../../apps/server/src/lib/http-timeouts.js';
import { setCoordinatorWake } from '../../apps/server/src/services/coordinator/coordinator-mode.js';
import {
  type Coordinator,
  startCoordinator,
} from '../../apps/server/src/services/coordinator/index.js';
import { extractText } from '../../apps/server/src/services/coordinator/service.js';
import { readOarStreamFileRecords } from '../../apps/server/src/services/oar/oar-stream-file-io.js';
import { oarStreamStoreOf } from '../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { seedDefaultRouting } from '../../apps/server/src/services/providers/routing-migration.js';
import { writeTopModels } from '../../apps/server/src/services/providers/top-models.js';
import {
  bootServer,
  createTestApiKey,
  insertMachine,
  req,
  type TestServer,
} from '../../apps/server/test/helpers.js';
import { findBlindingLeaks } from '../harness/product-tasks.js';
import { installVirtualClock, type VirtualClock } from '../harness/virtual-clock.js';
import {
  assignedModels,
  type CanaryProbe,
  COORDINATOR_MODEL_ENV,
  canaryFailureIsUnavailability,
  classifyCanary,
  classifyTrial,
  meterTrialSpend,
  type ProviderCall,
  type ScenarioVerdict,
  scenarioVerdictSchema,
  TrialIncomplete,
  type TrialOutcome,
  trialClassSchema,
} from './classify.js';

export const PROVIDER_ID = 'anthropic';
export const CREDENTIAL_ENV = 'SELF_USE_ANTHROPIC_API_KEY';
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

export const OPENCODE_GO_PROVIDER_ID = 'opencode-go';
export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';
export const OPENCODE_GO_MODEL = 'iceman-contributor-free';
export const OPENCODE_ZEN_PROVIDER_ID = 'opencode';
export const OPENCODE_ZEN_BASE_URL = 'https://opencode.ai/zen/v1';

export interface ProviderSpec {
  providerId: string;
  label: string;
  baseUrl: string;
  api: 'anthropic-messages' | 'openai-completions';
  authHeader?: boolean;
}

export function providerSpecForModel(model: string): ProviderSpec {
  const slash = model.indexOf('/');
  const prefix = slash >= 0 ? model.slice(0, slash) : null;
  const bare = slash >= 0 ? model.slice(slash + 1) : model;
  if (
    prefix === OPENCODE_ZEN_PROVIDER_ID ||
    (prefix === null && bare === 'deepseek-v4.1-flash-free')
  ) {
    return {
      providerId: OPENCODE_ZEN_PROVIDER_ID,
      label: 'OpenCode Zen',
      baseUrl: OPENCODE_ZEN_BASE_URL,
      api: 'openai-completions',
      authHeader: true,
    };
  }
  if (
    prefix === OPENCODE_GO_PROVIDER_ID ||
    (prefix === null && (bare === OPENCODE_GO_MODEL || bare === 'deepseek-v4.1-flash'))
  ) {
    return {
      providerId: OPENCODE_GO_PROVIDER_ID,
      label: 'OpenCode Go',
      baseUrl: OPENCODE_GO_BASE_URL,
      api: 'openai-completions',
      authHeader: true,
    };
  }
  return {
    providerId: PROVIDER_ID,
    label: 'Anthropic',
    baseUrl: ANTHROPIC_BASE_URL,
    api: 'anthropic-messages',
    authHeader: PROVIDER_PRESET_DEFAULTS[PROVIDER_ID]?.authHeader,
  };
}

export function providerSpecForRun(env: NodeJS.ProcessEnv = process.env): ProviderSpec {
  const raw = env[COORDINATOR_MODEL_ENV]?.trim();
  // Validate via assignedModels first so invalid overrides still throw consistently.
  const models = assignedModels(env);
  return providerSpecForModel(raw && raw !== '' ? raw : models.coordinator);
}

export class HarnessRefusal extends Error {
  override readonly name = 'HarnessRefusal';
}

export class HarnessInfraError extends Error {
  override readonly name = 'HarnessInfraError';
  constructor(
    readonly infraClass: 'infra' | 'infra:credentials',
    message: string,
  ) {
    super(message);
  }
}

export function readCredential(env: NodeJS.ProcessEnv = process.env): string {
  const key = env[CREDENTIAL_ENV]?.trim() ?? '';
  if (key === '')
    throw new HarnessInfraError('infra:credentials', `${CREDENTIAL_ENV} is missing or empty`);
  return key;
}

export function redact(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('[redacted]');
}

/** Refuses to start when a string the model can see carries a blinded token. */
export function assertBlinded(strings: Readonly<Record<string, string>>): void {
  const leaks = Object.entries(strings).flatMap(([label, value]) => {
    const hits = findBlindingLeaks(value);
    return hits.length > 0 ? [`${label}: [${hits.join(', ')}] in ${JSON.stringify(value)}`] : [];
  });
  if (leaks.length > 0) throw new HarnessRefusal(`blinding leak: ${leaks.join('; ')}`);
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function within(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep));
}

/** The run only ever uses a throwaway home and loopback ports; anything else is production-shaped. */
export function assertIsolatedStack(
  stack: { serverUrl?: string; homeDir: string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (stack.serverUrl !== undefined) {
    const host = new URL(stack.serverUrl).hostname;
    if (!LOOPBACK_HOSTS.has(host))
      throw new HarnessRefusal(
        `refusing server ${host}: the run only uses its own loopback server`,
      );
  }
  const home = realpathSync(stack.homeDir);
  if (!within(realpathSync(tmpdir()), home))
    throw new HarnessRefusal(
      `refusing home ${home}: it must be a throwaway directory under the temp root`,
    );
  for (const ambient of [env.CAIRN_HOME, env.CAIRN_DATA_DIR]) {
    if (ambient === undefined || ambient === '') continue;
    const real = existsSync(ambient) ? realpathSync(ambient) : resolve(ambient);
    if (within(real, home) || within(home, real))
      throw new HarnessRefusal(`refusing home ${home}: it overlaps the ambient ${ambient}`);
  }
}

export interface TappedProviderCall extends ProviderCall {
  url: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function usageOf(body: string): Usage {
  const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const take = (usage: Record<string, unknown> | null | undefined, replace: boolean) => {
    if (usage === undefined || usage === null || typeof usage !== 'object') return;
    const n = (key: string) =>
      typeof usage[key] === 'number' ? (usage[key] as number) : undefined;
    const set = (field: keyof Usage, value: number | undefined) => {
      if (value !== undefined && (replace || value > total[field])) total[field] = value;
    };
    const promptDetails =
      typeof usage.prompt_tokens_details === 'object' && usage.prompt_tokens_details !== null
        ? (usage.prompt_tokens_details as Record<string, unknown>)
        : undefined;
    const cached =
      promptDetails && typeof promptDetails.cached_tokens === 'number'
        ? (promptDetails.cached_tokens as number)
        : undefined;
    const anthropicInput = n('input_tokens');
    const openaiPrompt = n('prompt_tokens');
    // OpenAI chat/completions `prompt_tokens` includes `prompt_tokens_details.cached_tokens`,
    // whereas Anthropic `input_tokens` excludes `cache_read_input_tokens`. Subtract cached
    // tokens on the OpenAI path so `priceCalls` does not bill cached tokens twice.
    const uncachedInput =
      anthropicInput !== undefined
        ? anthropicInput
        : openaiPrompt !== undefined
          ? Math.max(0, openaiPrompt - (cached ?? 0))
          : undefined;
    set('input', uncachedInput);
    set('output', n('output_tokens') ?? n('completion_tokens'));
    set('cacheRead', n('cache_read_input_tokens') ?? cached);
    set('cacheWrite', n('cache_creation_input_tokens'));
  };
  const events = body.includes('data:')
    ? body.split('\n').flatMap((line) => {
        const data = line.startsWith('data:') ? line.slice(5).trim() : '';
        if (data === '' || data === '[DONE]') return [];
        try {
          const parsed: unknown = JSON.parse(data);
          return parsed !== null && typeof parsed === 'object'
            ? [parsed as Record<string, unknown>]
            : [];
        } catch {
          return [];
        }
      })
    : [safeJson(body)];
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    const message = event.message;
    if (message !== null && typeof message === 'object') {
      take((message as { usage?: Record<string, unknown> | null }).usage, false);
    }
    take(event.usage as Record<string, unknown> | null | undefined, false);
  }
  return total;
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function requestModel(body: string): string | null {
  const model = safeJson(body).model;
  return typeof model === 'string' ? model : null;
}

export interface ProviderTap {
  /** Loopback address the stack registers as the Coordinator provider base URL. */
  baseUrl: string;
  /** Loopback address handed to OAR workers so worker model calls are tagged `origin: 'task'`. */
  taskBaseUrl: string;
  port: number;
  calls: () => Promise<TappedProviderCall[]>;
  close: () => Promise<void>;
}

function parseTapRequestPath(rawUrl: string | undefined): {
  origin: 'coordinator' | 'task';
  upstreamPath: string;
} {
  const raw = rawUrl ?? '/';
  if (raw === '/_task' || raw.startsWith('/_task/') || raw.startsWith('/_task?')) {
    const rest = raw.slice('/_task'.length);
    return {
      origin: 'task',
      upstreamPath: rest === '' || rest.startsWith('?') ? `/${rest}` : rest,
    };
  }
  return { origin: 'coordinator', upstreamPath: raw };
}

/** Request headers the relay never forwards: the connection's own, and what fetch recomputes. */
const HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);
/** Response headers that stop being true once fetch has decoded the body. */
const DECODED_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'transfer-encoding',
]);

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * A loopback relay in front of the provider. The OAR Coordinator calls the model from its own
 * pi subprocess, so only an address every process is sent to can see its calls. Records the model
 * id, status and token usage of each call; never headers or keys.
 */
export async function startProviderTap(
  upstream: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderTap> {
  const pending: Promise<TappedProviderCall>[] = [];
  const activeAborts = new Set<AbortController>();
  const empty = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const relay = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<TappedProviderCall> => {
    response.on('error', () => {});
    const routed = parseTapRequestPath(request.url);
    const url = `${upstream}${routed.upstreamPath}`;
    const body = await readBody(request);
    const call = {
      url,
      model: requestModel(body.toString('utf8')),
      origin: routed.origin,
    };
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (value !== undefined && !HOP_HEADERS.has(name))
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    if (upstream.includes('opencode.ai') && !headers.has('x-opencode-session')) {
      headers.set('x-opencode-session', `tap-${routed.origin}`);
    }
    const abort = new AbortController();
    activeAborts.add(abort);
    response.on('close', () => {
      if (!response.writableFinished) abort.abort();
    });
    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetchImpl(url, {
        method: request.method ?? 'POST',
        headers,
        ...(request.method === 'GET' || request.method === 'HEAD'
          ? {}
          : { body: new Uint8Array(body) }),
        signal: abort.signal,
      });
    } catch {
      activeAborts.delete(abort);
      if (!response.headersSent) response.writeHead(502);
      response.end();
      return { ...call, status: null, ...empty };
    }
    const outHeaders: Record<string, string> = {};
    upstreamResponse.headers.forEach((value, name) => {
      if (!DECODED_HEADERS.has(name)) outHeaders[name] = value;
    });
    response.writeHead(upstreamResponse.status, outHeaders);
    const decoder = new TextDecoder();
    let text = '';
    try {
      if (upstreamResponse.body !== null)
        for await (const chunk of upstreamResponse.body) {
          response.write(chunk);
          text += decoder.decode(chunk, { stream: true });
        }
      text += decoder.decode();
    } catch {
      // A relay cut short still reports what it saw.
    } finally {
      activeAborts.delete(abort);
    }
    response.end();
    const usage = usageOf(text);
    return {
      ...call,
      status: upstreamResponse.status,
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
    };
  };
  const server: Server = createServer((request, response) => {
    const routed = parseTapRequestPath(request.url);
    const isProbe = request.method === 'GET' || request.method === 'HEAD';
    const promise = relay(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
      return {
        url: `${upstream}${routed.upstreamPath}`,
        model: null,
        origin: routed.origin,
        status: null,
        ...empty,
      };
    });
    // Non-inference GET/HEAD probes (e.g. /models discovery) carry no request model and
    // should not be classified as off-assignment model calls.
    if (!isProbe) pending.push(promise);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('the provider tap did not bind a loopback port');
  let closed: Promise<void> | undefined;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const tap: ProviderTap = {
    baseUrl,
    taskBaseUrl: `${baseUrl}/_task`,
    port: address.port,
    calls: () => Promise.all(pending),
    close: () => {
      closed ??= new Promise<void>((done) => {
        for (const abort of [...activeAborts]) abort.abort();
        server.closeAllConnections();
        server.close(() => done());
      });
      return closed;
    },
  };
  meterTrialSpend(async () => priceCalls(await tap.calls()));
  return tap;
}

export function catalogCost(model: string | null) {
  return Object.values(PROVIDER_PRESET_DEFAULTS)
    .flatMap((preset) => preset.models)
    .find((m) => m.id === model)?.cost;
}

export function assignedModelsCostMoney(env: NodeJS.ProcessEnv = process.env): boolean {
  const { coordinator, task } = assignedModels(env);
  return [coordinator, task].some((model) => {
    const cost = catalogCost(model);
    return cost !== undefined && Object.values(cost).some((price) => price > 0);
  });
}

/** Dollar cost of tapped calls at the catalog prices (per million tokens). */
export function priceCalls(calls: readonly TappedProviderCall[]): number {
  let usd = 0;
  for (const call of calls) {
    const cost = catalogCost(call.model);
    if (cost === undefined) continue;
    usd +=
      (call.inputTokens * cost.input +
        call.outputTokens * cost.output +
        call.cacheReadTokens * cost.cacheRead +
        call.cacheWriteTokens * cost.cacheWrite) /
      1_000_000;
  }
  return usd;
}

export const trialRecordSchema = z.object({
  class: trialClassSchema,
  reason: z.string(),
  failedChecks: z.array(z.string()),
  models: z.array(z.string()),
  costUsd: z.number(),
});

export const scenarioResultSchema = z.object({
  scenario: z.string(),
  verdict: scenarioVerdictSchema,
  caseId: z.string().optional(),
  repetitions: z.array(z.object({ final: trialClassSchema, attempts: z.array(trialRecordSchema) })),
});

export const runResultSchema = z.object({
  schema: z.literal('self-use-run/1'),
  status: z.enum(['complete', 'incomplete', 'infra', 'infra:credentials']),
  startedAt: z.string(),
  scenarios: z.array(scenarioResultSchema),
});
export type RunResult = z.infer<typeof runResultSchema>;

/** `incomplete` when any scenario ended before its checks could run; credentials win over everything. */
export function runStatus(verdicts: readonly ScenarioVerdict[]): RunResult['status'] {
  if (verdicts.includes('infra:credentials')) return 'infra:credentials';
  return verdicts.includes('incomplete') ? 'incomplete' : 'complete';
}

const DATE_SHIM = `#!/bin/sh
# Prints the virtual date: the real clock plus the offset the harness keeps in clock-offset-ms.
offset=$(cat "$(dirname "$0")/clock-offset-ms" 2>/dev/null || echo 0)
now_ms=$(( $(/bin/date +%s) * 1000 + offset ))
epoch=$(( now_ms / 1000 ))
for arg in "$@"; do
  case "$arg" in
    -d|--date|--date=*|-s|--set|--set=*|-r|--reference|--reference=*) exec /bin/date "$@" ;;
  esac
done
exec /bin/date -d "@$epoch" "$@"
`;

export interface ShellClockShim {
  dir: string;
  setOffset: (offsetMs: number) => void;
  restore: () => void;
}

/**
 * The daemon's children inherit this process's PATH but not its patched `Date.now`, so a
 * shell `date` would print the real day. A `date` ahead on PATH prints the virtual one.
 * Only the `date` command found through PATH is covered; an absolute `/bin/date` is not.
 */
export function installShellClockShim(dir: string): ShellClockShim {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, 'date');
  writeFileSync(script, DATE_SHIM);
  chmodSync(script, 0o755);
  const offsetFile = join(dir, 'clock-offset-ms');
  writeFileSync(offsetFile, '0');
  const previousPath = process.env.PATH ?? '';
  process.env.PATH = `${dir}:${previousPath}`;
  return {
    dir,
    setOffset: (offsetMs) => writeFileSync(offsetFile, String(offsetMs)),
    restore: () => {
      process.env.PATH = previousPath;
    },
  };
}

export interface CanaryDeps {
  probe: (model: string) => Promise<CanaryProbe>;
  report?: (line: string) => void;
}

export function canaryFailureLine(probe: CanaryProbe): string {
  return `canary failed: ${probe.model} status=${probe.status ?? 'no-response'}${probe.detail ? ` ${probe.detail}` : ''}`;
}

async function canaryDetail(response: Response): Promise<string | undefined> {
  const body = await response.text();
  if (response.ok) return undefined;
  try {
    const error = (JSON.parse(body) as { error?: { type?: unknown; message?: unknown } }).error;
    return (
      [error?.type, error?.message].filter((v) => typeof v === 'string').join(': ') || undefined
    );
  } catch {
    return undefined;
  }
}

/** One-token call to each assigned model before any scenario runs. */
export async function runCanary(
  deps: CanaryDeps,
  startedAt = new Date().toISOString(),
): Promise<(RunResult & { unavailable: boolean }) | null> {
  const probes = await Promise.all(
    [...new Set(Object.values(assignedModels()))].map((m) => deps.probe(m)),
  );
  const verdict = classifyCanary(probes);
  if (verdict === 'ok') return null;
  const report = deps.report ?? console.error;
  for (const probe of probes) {
    if (probe.status === null || probe.status < 200 || probe.status >= 300)
      report(canaryFailureLine(probe));
  }
  return {
    schema: 'self-use-run/1',
    status: verdict,
    startedAt,
    scenarios: [],
    unavailable: verdict === 'infra' && canaryFailureIsUnavailability(probes),
  };
}

export function anthropicCanaryProbe(apiKey: string, fetchImpl: typeof fetch = fetch) {
  return async (model: string): Promise<CanaryProbe> => {
    try {
      const response = await fetchImpl(`${ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'Reply with one character.' }],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const detail = await canaryDetail(response);
      return { model, status: response.status, ...(detail === undefined ? {} : { detail }) };
    } catch {
      return { model, status: null };
    }
  };
}

export function openAiCompatibleCanaryProbe(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
) {
  return async (model: string): Promise<CanaryProbe> => {
    try {
      const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          'x-opencode-session': `canary-${Date.now()}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'Reply with one character.' }],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const detail = await canaryDetail(response);
      return { model, status: response.status, ...(detail === undefined ? {} : { detail }) };
    } catch {
      return { model, status: null };
    }
  };
}

export function canaryProbeForRun(apiKey: string, env: NodeJS.ProcessEnv = process.env) {
  const provider = providerSpecForRun(env);
  if (provider.api === 'openai-completions')
    return openAiCompatibleCanaryProbe(provider.baseUrl, apiKey);
  return anthropicCanaryProbe(apiKey);
}

export interface StackSpec {
  apiKey: string;
  requestProject?: string;
  webDir?: string;
}

const AUTHORED_LABELS = {
  providerLabel: 'Anthropic',
  tempPrefix: 'cairn-run-',
} as const;

/** Every string the harness writes where the model can read it. */
export function harnessAuthoredStrings(
  extra: Readonly<Record<string, string>> = {},
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const models = assignedModels(env);
  const provider = providerSpecForModel(models.coordinator);
  return {
    providerId: provider.providerId,
    providerLabel: provider.label,
    tempPrefix: AUTHORED_LABELS.tempPrefix,
    coordinatorModel: models.coordinator,
    taskModel: models.task,
    ...extra,
  };
}

export interface SelfUseStack {
  s: TestServer;
  teamId: string;
  homeDir: string;
  /** HOME of every process the stack starts, the Coordinator's shell included: the owner's computer here. */
  ownerHome: string;
  clock: VirtualClock;
  tap: ProviderTap;
  coordinator: Coordinator;
  shellClock: ShellClockShim;
  close: () => Promise<void>;
}

async function api(s: TestServer, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await req(s.app, method, path, body);
  const text = await response.text();
  if (response.status >= 300) throw new Error(`${method} ${path} -> ${response.status}`);
  return text === '' ? null : (JSON.parse(text) as unknown);
}

/**
 * Points HOME at a throwaway folder while the stack runs. The OAR Coordinator's shell is a pi
 * subprocess on this host that inherits this process's environment, so without it `~/Documents`
 * would be the owner's real folder. Pins COREPACK_HOME to the pre-stack HOME's Corepack cache
 * when unset so offline pnpm invocations (such as code-task's hidden-test scorer) still find
 * cached package managers instead of looking in the empty throwaway HOME.
 */
function useThrowawayHome(dir: string): () => void {
  const previousHome = process.env.HOME;
  const previousCorepackHome = process.env.COREPACK_HOME;
  if (!previousCorepackHome?.trim() && previousHome) {
    process.env.COREPACK_HOME = join(previousHome, '.cache', 'node', 'corepack');
  }
  process.env.HOME = dir;
  return () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCorepackHome === undefined) delete process.env.COREPACK_HOME;
    else process.env.COREPACK_HOME = previousCorepackHome;
  };
}

/**
 * Removes every `SELF_USE_*` entry from `process.env` while the stack runs so the Coordinator's
 * pi child never inherits the metered eval key or runner settings.
 */
const SANDBOX_GIT_ENV: ReadonlySet<string> = new Set(['GIT_CONFIG_PARAMETERS']);

function hideSelfUseEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('SELF_USE_') && !SANDBOX_GIT_ENV.has(key)) continue;
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** Runs every teardown step even if earlier steps throw; rethrows the error or an AggregateError. */
export const TEARDOWN_STEP_MS = 30_000;

export type TeardownStep = readonly [name: string, run: () => unknown];

export async function runTeardownSteps(
  steps: ReadonlyArray<TeardownStep>,
  stepMs = TEARDOWN_STEP_MS,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const [name, run] of steps) {
    let timer: NodeJS.Timeout | undefined;
    const abandoned = Symbol('abandoned');
    const limit = new Promise<typeof abandoned>((done) => {
      timer = setTimeout(() => done(abandoned), stepMs);
    });
    try {
      const outcome = await Promise.race([Promise.resolve().then(run), limit]);
      if (outcome === abandoned)
        progress('teardown', `${name} still running after ${stepMs} ms, abandoned`);
    } catch (error) {
      errors.push(error);
    } finally {
      clearTimeout(timer);
    }
  }
  return errors;
}

async function runTeardown(steps: ReadonlyArray<TeardownStep>): Promise<void> {
  const errors = await runTeardownSteps(steps);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'teardown failed');
}

async function runTeardownAndRethrow(
  primary: unknown,
  steps: ReadonlyArray<TeardownStep>,
): Promise<never> {
  const errors = [primary, ...(await runTeardownSteps(steps))];
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, 'failed with teardown errors');
}

/**
 * A fresh isolated server with the real Coordinator. The provider is registered through the
 * product's own HTTP API at the address of the stack's provider tap; the Coordinator and the
 * tasks each have their own routing rule.
 */
export async function openStack(
  spec: StackSpec,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SelfUseStack> {
  const models = assignedModels(env);
  const provider = providerSpecForRun(env);
  assertBlinded(harnessAuthoredStrings({}, env));
  const homeDir = mkdtempSync(join(tmpdir(), AUTHORED_LABELS.tempPrefix));
  const sub = (name: string) => {
    const dir = join(homeDir, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  let tap: ProviderTap | undefined;
  let s: TestServer | undefined;
  let coordinator: Coordinator | undefined;
  const ownerHome = sub('owner-home');
  const restoreHome = useThrowawayHome(ownerHome);
  const restoreSelfUseEnv = hideSelfUseEnv();
  const shellClock = installShellClockShim(join(homeDir, 'shell-bin'));
  const clock = installVirtualClock({ onAdvance: shellClock.setOffset });
  try {
    assertIsolatedStack({ homeDir }, env);
    tap = await startProviderTap(provider.baseUrl);
    s = bootServer({
      homeDir: sub('home'),
      dataDir: sub('data'),
      reposDir: sub('repos'),
      attachmentsDir: sub('files'),
      skillsDir: sub('skills'),
      workspacesDir: sub('workspaces'),
      ...(spec.webDir ? { webDir: spec.webDir } : {}),
    });
    const teamId = s.team.id;
    insertMachine(s);
    seedDefaultRouting(s.db);
    const preset = PROVIDER_PRESET_DEFAULTS[provider.providerId];
    const entries = [...new Set(Object.values(models))].map((id) => {
      const known = preset?.models.find((m) => m.id === id);
      return known ?? { id, name: id };
    });
    await api(s, 'POST', `/api/teams/${teamId}/providers`, {
      providerId: provider.providerId,
      label: provider.label,
      baseUrl: tap.baseUrl,
      api: provider.api,
      ...(provider.authHeader === undefined ? {} : { authHeader: provider.authHeader }),
      apiKey: spec.apiKey,
      models: entries,
    });
    await api(s, 'PATCH', `/api/teams/${teamId}/routing-rules/coordinator`, {
      provider: provider.providerId,
      modelId: models.coordinator,
    });
    writeTopModels(s.db, teamId, [
      { provider: provider.providerId, modelId: models.task, thinkingLevel: null },
    ]);
    coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        convHub: s.convHub,
      },
      storageDir: sub('coordinator'),
      oarStreamStore: oarStreamStoreOf(s.ctx),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      heartbeatMs: 1_000,
      tickMs: 3_600_000,
      stopPollMs: 50,
    });
    const running = coordinator;
    setCoordinatorWake((threadId) => running.wake(threadId));
    const opened = { s, teamId, homeDir, ownerHome, clock, tap, coordinator, shellClock };
    return {
      ...opened,
      close: async () => {
        await runTeardown([
          ['coordinator wake', () => setCoordinatorWake(() => {})],
          ['coordinator close', () => opened.coordinator.close()],
          ['provider tap close', () => opened.tap.close()],
          ['virtual clock restore', () => opened.clock.restore()],
          ['shell clock restore', () => opened.shellClock.restore()],
          ['home restore', () => restoreHome()],
          ['env restore', () => restoreSelfUseEnv()],
          ['server dispose', () => opened.s.dispose()],
          ['stack directory removal', () => rmSync(homeDir, { recursive: true, force: true })],
        ]);
      },
    };
  } catch (error) {
    return await runTeardownAndRethrow(error, [
      ['coordinator wake', () => setCoordinatorWake(() => {})],
      ['coordinator close', () => coordinator?.close()],
      ['provider tap close', () => tap?.close()],
      ['virtual clock restore', () => clock.restore()],
      ['shell clock restore', () => shellClock.restore()],
      ['home restore', () => restoreHome()],
      ['env restore', () => restoreSelfUseEnv()],
      ['server dispose', () => s?.dispose()],
      ['stack directory removal', () => rmSync(homeDir, { recursive: true, force: true })],
    ]);
  }
}

export interface CoordinatorReply {
  threadId: string;
  text: string;
  /** Every assistant message of the thread in order; the last one is the answer. */
  texts: string[];
  usageModels: string[];
}

/** Sends one message to the Coordinator through the product's own endpoint and waits for the turn. */
const SETTLED_WORKER_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'disposed',
  'failed',
  'stopped',
  'warm_idle',
  'parked_offline',
]);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function settleDispatchedWork(stack: {
  s: { db: SelfUseStack['s']['db'] };
  coordinator: Pick<SelfUseStack['coordinator'], 'idle'>;
}): Promise<boolean> {
  const workers = () =>
    stack.s.db
      .select({ id: session.id, status: session.status })
      .from(session)
      .where(eq(session.kind, 'worker'))
      .all();
  const hasPendingTurn = () =>
    stack.s.db
      .select({ state: coordinatorInput.state })
      .from(coordinatorInput)
      .all()
      .some((row) => row.state === 'pending');
  if (workers().length === 0 && !hasPendingTurn()) return false;
  let quiet = 0;
  while (quiet < 2) {
    await stack.coordinator.idle();
    if (workers().some((w) => !SETTLED_WORKER_STATUSES.has(w.status)) || hasPendingTurn()) {
      quiet = 0;
      await pause(100);
    } else {
      quiet += 1;
      await pause(300);
    }
  }
  return true;
}

export async function askCoordinator(
  stack: SelfUseStack,
  content: string,
  options: { tz?: string; projectId?: string } = {},
): Promise<CoordinatorReply> {
  assertBlinded({ request: content });
  const { s } = stack;
  const sent = (await api(s, 'POST', `/api/teams/${stack.teamId}/chief/threads`, {
    content,
    ...(options.tz === undefined ? {} : { tz: options.tz }),
    ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
  })) as {
    thread: { id: string };
  };
  const threadId = sent.thread.id;
  await stack.coordinator.idle();
  const texts = s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
    .orderBy(asc(chiefMessage.createdAt), sql`rowid asc`)
    .all()
    .flatMap((row) => {
      const text = extractText(row.content)?.trim();
      return text ? [text] : [];
    });
  const usageModels = s.db
    .select({ model: chiefTurnUsage.model })
    .from(chiefTurnUsage)
    .where(eq(chiefTurnUsage.threadId, threadId))
    .all()
    .map((row) => row.model);
  return { threadId, text: texts.join('\n'), texts, usageModels: [...new Set(usageModels)] };
}

/**
 * Failed execution turns for this trial. The legacy `step` table is gone; the
 * OAR `session` row is the execution unit now, so a failed session stands in
 * for the old failed step.
 */
export function failedTurnCount(stack: SelfUseStack): number {
  return stack.s.db.select().from(session).where(eq(session.status, 'failed')).all().length;
}

/** One tool call the Coordinator's runtime made, as its OAR stream recorded it. */
export interface CoordinatorToolCall {
  name: string;
  /** Every input the runtime reported for the call, joined. */
  input: string;
}

function readStreamToolCalls(
  stack: SelfUseStack,
  sessionKinds: ReadonlySet<string>,
): CoordinatorToolCall[] {
  const allowedIds = new Set(
    stack.s.db
      .select({ id: session.id, kind: session.kind })
      .from(session)
      .all()
      .filter((row) => sessionKinds.has(row.kind))
      .map((row) => row.id),
  );
  const dirs = [join(stack.s.homeDir, 'streams'), join(stack.homeDir, 'coordinator')];
  const calls = new Map<string, CoordinatorToolCall>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const sessionIds = readdirSync(dir)
      .filter((file) => file.endsWith('.jsonl'))
      .map((file) => file.slice(0, -'.jsonl'.length))
      .filter((id) => allowedIds.size === 0 || allowedIds.has(id));
    for (const sessionId of sessionIds)
      for (const record of readOarStreamFileRecords(dir, sessionId)) {
        if (record.kind !== 'tool') continue;
        const payload = record.payload as {
          stage?: string;
          callId?: string;
          tool?: string;
          toolName?: string;
          input?: string;
        };
        if (typeof payload.callId !== 'string') continue;
        const key = `${sessionId}/${payload.callId}`;
        const call = calls.get(key) ?? { name: '', input: '' };
        if (payload.stage === 'started') call.name = payload.toolName ?? payload.tool ?? '';
        if (
          typeof payload.input === 'string' &&
          (payload.stage === 'started' || payload.stage === 'input')
        )
          call.input = call.input === '' ? payload.input : `${call.input}\n${payload.input}`;
        calls.set(key, call);
      }
  }
  return [...calls.values()];
}

/** The Coordinator's own tool calls (shell, file reads and writes, MCP tools), read from its OAR streams. */
export function coordinatorToolCalls(stack: SelfUseStack): CoordinatorToolCall[] {
  return readStreamToolCalls(stack, new Set(['coordinator']));
}

/** Every tool call recorded across both Coordinator and OAR Worker streams in this stack. */
export function allStackToolCalls(stack: SelfUseStack): CoordinatorToolCall[] {
  return readStreamToolCalls(stack, new Set(['coordinator', 'worker']));
}

/** Every execution session the trial opened, as evidence for the scorecard. */
export function sessionEvidence(
  stack: SelfUseStack,
): Array<{ id: string; kind: string; status: string }> {
  return stack.s.db
    .select()
    .from(session)
    .all()
    .map((row) => ({ id: row.id, kind: row.kind, status: row.status }));
}

const PROCESS_START_MS = performance.now();

export function progress(phase: string, detail = ''): void {
  const seconds = ((performance.now() - PROCESS_START_MS) / 1000).toFixed(1);
  process.stderr.write(`[self-use +${seconds}s] ${phase}${detail === '' ? '' : `: ${detail}`}\n`);
}

const STREAM_TAIL_BYTES = 256 * 1024;

export function lastStreamActivity(
  streamsDir: string,
  sessionId: string,
): { at: number; kind: string } | null {
  const file = join(streamsDir, `${sessionId}.jsonl`);
  if (!existsSync(file)) return null;
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, STREAM_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (size > length) lines.shift();
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const record = JSON.parse(lines[i] as string) as { at?: unknown; kind?: unknown };
        if (
          typeof record.at === 'number' &&
          typeof record.kind === 'string' &&
          record.kind !== 'lifecycle'
        )
          return { at: record.at, kind: record.kind };
      } catch {}
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Rejects with TrialIncomplete when `work` outlasts `ms`: a wall cap is not evidence about the product. */
export async function withinMs<T>(label: string, work: Promise<T>, ms = 5 * 60_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TrialIncomplete(`${label} exceeded ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AttachedDaemon {
  serverUrl: string;
  machineId: string;
  daemonLog: () => string;
  close: () => Promise<void>;
}

export interface DaemonSpec {
  /** Cairn home whose `tools/` directory already holds the managed agent-browser and Chrome; it is only read. */
  toolsHome: string;
  name?: string;
  /** How long enrolling and coming online may take before the attach fails. */
  waitMs?: number;
  /** Minimum free workspace disk space (MB) required for ephemeral eval workers. Defaults to 256 MB. */
  diskFloorMb?: number;
}

/** The managed agent-browser and Chrome a runner drives, read from `<toolsHome>/tools`. */
export async function managedBrowser(
  toolsHome: string,
): Promise<{ binary: string; chrome: string }> {
  const { agentBrowserInstallRoot, createAgentBrowserManaged, createChromeManaged } = await import(
    '../../apps/daemon/src/backend/agent-browser-managed.js'
  );
  const browser = createAgentBrowserManaged({
    root: agentBrowserInstallRoot(toolsHome, 'agent-browser'),
  }).current();
  const chrome = createChromeManaged({
    root: agentBrowserInstallRoot(toolsHome, 'chrome-for-testing'),
  }).current();
  if (browser === null || chrome === null)
    throw new HarnessRefusal(
      `${join(toolsHome, 'tools')} holds no managed agent-browser and Chrome, so the eval runner would have no browser; install them once through a Cairn runner on this host`,
    );
  return { binary: browser.binPath, chrome: chrome.binPath };
}

function rewritePiProvidersToTaskTap(bodyText: string, tap: ProviderTap): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      piAgent?: { providers?: Record<string, { baseUrl?: unknown }> };
    };
    const providers = parsed.piAgent?.providers;
    if (!providers || typeof providers !== 'object') return bodyText;
    let changed = false;
    for (const entry of Object.values(providers)) {
      if (entry && typeof entry === 'object' && entry.baseUrl === tap.baseUrl) {
        entry.baseUrl = tap.taskBaseUrl;
        changed = true;
      }
    }
    return changed ? JSON.stringify(parsed) : bodyText;
  } catch {
    return bodyText;
  }
}

export interface RunnerHttpServer {
  serverUrl: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * Serves the stack's Hono app on a loopback port for local or remote OAR runners, rewriting
 * `/api/machine/oar/credential` provider baseUrls to `stack.tap.taskBaseUrl` so every OAR worker
 * LLM request is metered and tagged `origin: 'task'`.
 */
export async function serveRunnerApp(stack: SelfUseStack): Promise<RunnerHttpServer> {
  const { serve } = await import('@hono/node-server');
  const { closeUnclaimedUpgrades } = await import('../../apps/server/src/lib/upgrade-claims.js');
  const { attachTeamStreamSockets } = await import(
    '../../apps/server/src/services/conversations/team-stream-socket.js'
  );
  const wrappedFetch: typeof stack.s.app.fetch = async (request, env, executionCtx) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    let forwardReq = request;
    if (pathname === '/api/machine/oar/credential') {
      const reqHeaders = new Headers(request.headers);
      reqHeaders.delete('accept-encoding');
      forwardReq = new Request(request, { headers: reqHeaders });
    }
    const res = await stack.s.app.fetch(forwardReq, env, executionCtx);
    if (pathname === '/api/machine/oar/credential' && res.status === 200) {
      const text = await res.text();
      const rewritten = rewritePiProvidersToTaskTap(text, stack.tap);
      const headers = new Headers(res.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      return new Response(rewritten, { status: res.status, headers });
    }
    return res;
  };
  const server = serve({ fetch: wrappedFetch, port: 0, hostname: '127.0.0.1' }) as Server;
  applyServerHttpTimeouts(server);
  const stopTeamStreams = attachTeamStreamSockets(server, stack.s.ctx);
  const stopUnclaimedUpgrades = closeUnclaimedUpgrades(server);
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address();
  const stopServer = async () => {
    stopUnclaimedUpgrades();
    stopTeamStreams();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  if (address === null || typeof address === 'string') {
    await stopServer();
    throw new Error('stack server did not bind a loopback port');
  }
  const serverUrl = `http://127.0.0.1:${address.port}`;
  assertIsolatedStack({ serverUrl, homeDir: stack.homeDir });
  return { serverUrl, port: address.port, close: stopServer };
}

function daemonMcpBridgeRunner(): { command: string; args: readonly string[] } {
  const daemonCliPath = resolve(import.meta.dirname, '../../apps/daemon/src/cli.ts');
  let tsxArgs: string[];
  try {
    const tsxPath = createRequire(import.meta.url).resolve('tsx');
    tsxArgs = ['--import', pathToFileURL(tsxPath).href];
  } catch {
    tsxArgs = ['--import', 'tsx'];
  }
  return { command: process.execPath, args: [...tsxArgs, daemonCliPath, 'mcp-bridge'] };
}

/**
 * Serves the stack's app on a loopback port and connects the product's OAR runner to it through
 * its own enrollment, presence and machine stream, with a live OAR `pi` worker runtime bound
 * strictly to the stack's provider tap (`origin: 'task'`).
 */
export async function attachDaemon(stack: SelfUseStack, spec: DaemonSpec): Promise<AttachedDaemon> {
  const browser = await managedBrowser(spec.toolsHome);
  const { s } = stack;
  const { RunnerAccess } = await import('../../apps/daemon/src/machine-credential.js');
  const { buildOarWorkerRuntime, createOarHostTools } = await import(
    '../../apps/daemon/src/cli.js'
  );
  const { loadDaemonConfig } = await import('../../apps/daemon/src/config.js');
  const { createDaemonLogger } = await import('../../apps/daemon/src/log.js');
  const { connectOarMachineRunner } = await import('../../apps/daemon/src/machine-oar-runner.js');
  const { createMachineToolService } = await import(
    '../../apps/daemon/src/machine-tools/service.js'
  );
  const { createRuntimeEnvResolver } = await import('../../apps/daemon/src/oar-runtime-env.js');
  const { loadMachineJson, statePaths } = await import('../../apps/daemon/src/state.js');
  const { readDeviceKey } = await import('@cairn/shared/runner-credential');
  const runnerHttp = await serveRunnerApp(stack);
  const stopServer = runnerHttp.close;
  const previousBrowserEnv = {
    AGENT_BROWSER_BINARY: process.env.AGENT_BROWSER_BINARY,
    AGENT_BROWSER_EXECUTABLE_PATH: process.env.AGENT_BROWSER_EXECUTABLE_PATH,
  };
  const restoreBrowserEnv = () => {
    for (const [name, value] of Object.entries(previousBrowserEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const stop = new AbortController();
  const waitMs = spec.waitMs ?? 60_000;
  const giveUp = setTimeout(() => stop.abort(), waitMs);
  let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
  try {
    const { serverUrl } = runnerHttp;
    const key = createTestApiKey(
      { db: s.db },
      {
        teamId: stack.teamId,
        name: 'machine-bootstrap',
        gitAccess: false,
        mcpAccess: false,
        machineAccess: true,
        toolGrants: { read: [], write: [] },
      },
    );
    const home = join(stack.homeDir, 'runner-home');
    const emptyUserHome = join(home, 'isolated-user-home');
    mkdirSync(join(home, 'skills'), { recursive: true });
    mkdirSync(emptyUserHome, { recursive: true });
    const config = loadDaemonConfig(
      {
        serverUrl,
        apiKey: key.plaintext,
        teamId: stack.teamId,
        home,
        skillsDir: join(home, 'skills'),
        name: spec.name ?? 'workstation',
      },
      {},
    );
    const paths = statePaths(config.home, config.workspacesDir);
    process.env.AGENT_BROWSER_BINARY = browser.binary;
    process.env.AGENT_BROWSER_EXECUTABLE_PATH = browser.chrome;
    const machineTools = createMachineToolService({
      serverUrl,
      profilesRoot: join(paths.home, 'browser-profiles'),
    });
    let access: InstanceType<typeof RunnerAccess> | undefined;
    const postMachineJson = async <T>(path: string, body: unknown): Promise<T> => {
      const enrolled = loadMachineJson(paths);
      if (enrolled === null) throw new Error('the runner is not enrolled; worker cannot post');
      const deviceKey = readDeviceKey(paths.home);
      let token = enrolled.token ?? '';
      let fetchImpl: typeof fetch = fetch;
      if (deviceKey !== undefined) {
        access ??= new RunnerAccess({
          origin: config.serverUrl,
          machineId: enrolled.machineId,
          key: deviceKey,
          fetchImpl: fetch,
        });
        token = access.bearerHint();
        fetchImpl = access.fetch(fetch);
      }
      const response = await fetchImpl(new URL(path, config.serverUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(
          `machine post ${path} failed (${response.status}): ${detail.slice(0, 300)}`,
        );
      }
      return (await response.json()) as T;
    };
    const fetchCredential = async (request: {
      sessionId: string;
      runEpoch: number;
      requestId: string;
    }) =>
      machineOarWorkerCredentialResponseSchema.parse(
        await postMachineJson('/api/machine/oar/credential', request),
      );
    const bridgeRunner = daemonMcpBridgeRunner();
    runner = await connectOarMachineRunner({
      config,
      paths,
      logger: createDaemonLogger({ logFile: paths.daemonLog }),
      signal: stop.signal,
      diskFloorMb: spec.diskFloorMb ?? 256,
      release: {
        version: null,
        autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
      },
      probeCapabilities: async () => ({}),
      machineTools,
      worker: buildOarWorkerRuntime({
        home: paths.home,
        runnerCommand: bridgeRunner.command,
        runnerArgs: bridgeRunner.args,
        fetchCredential,
        resolveRuntimeEnv: createRuntimeEnvResolver({
          home: paths.home,
          userHome: emptyUserHome,
          fetchCredential,
        }),
        createTools: async (worker, live) =>
          createOarHostTools(
            config,
            paths,
            {
              cwd: worker.cwd,
              sessionId: worker.sessionId,
              runEpoch: live.runEpoch,
              isClosed: live.isClosed,
              onSessionClosed: live.onSessionClosed,
            },
            machineTools,
          ),
      }),
    });
    const machineId = runner.machineId;
    const ready = () => {
      const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
      return (
        row?.online === true &&
        (row.capabilities?.machineTools?.length ?? 0) > 0 &&
        s.machineHub.isConnected(machineId)
      );
    };
    while (!ready()) {
      if (stop.signal.aborted)
        throw new Error(`the runner did not come online within ${waitMs} ms`);
      await new Promise((done) => setTimeout(done, 50));
    }
    clearTimeout(giveUp);
    const attached = runner;
    const readLog = () => {
      try {
        return readFileSync(paths.daemonLog, 'utf8');
      } catch {
        return '';
      }
    };
    return {
      serverUrl,
      machineId,
      daemonLog: readLog,
      close: async () => {
        await runTeardown([
          ['runner dispose', () => attached.dispose()],
          ['runner abort', () => stop.abort()],
          ['runner http close', () => stopServer()],
          ['browser env restore', () => restoreBrowserEnv()],
        ]);
      },
    };
  } catch (error) {
    const timedOut = stop.signal.aborted;
    const primary =
      runner === undefined && timedOut
        ? new Error(`the runner did not enroll within ${waitMs} ms`, { cause: error })
        : error;
    return await runTeardownAndRethrow(primary, [
      ['runner enrollment timer', () => clearTimeout(giveUp)],
      ['runner abort', () => stop.abort()],
      ['runner dispose', () => runner?.dispose()],
      ['runner http close', () => stopServer()],
      ['browser env restore', () => restoreBrowserEnv()],
    ]);
  }
}

export interface TrialReport {
  failedChecks: string[];
  calls: TappedProviderCall[];
  costUsd: number;
  /** False when a cap stopped the trial before its checks could run. */
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

export function outcomeOfReport(report: TrialReport): TrialOutcome {
  const verdict = classifyTrial({
    checksPassed: report.failedChecks.length === 0,
    checksRan: report.checksRan,
    calls: report.calls,
  });
  return {
    class: verdict.class,
    reason: verdict.reason,
    failedChecks: report.failedChecks,
    models: [...new Set(report.calls.map((c) => c.model ?? 'unknown'))],
    costUsd: report.costUsd,
  };
}

/** The shape every scenario's trial result has in common. */
export function reportOf(trial: {
  grade: { failedChecks: string[] };
  calls: TappedProviderCall[];
  costUsd: number;
  checksRan: boolean;
  evidence: Record<string, unknown>;
}): TrialReport {
  return {
    failedChecks: trial.grade.failedChecks,
    calls: trial.calls,
    costUsd: trial.costUsd,
    checksRan: trial.checksRan,
    evidence: trial.evidence,
  };
}

export function isEntryPoint(metaUrl: string): boolean {
  return process.argv[1] !== undefined && metaUrl === pathToFileURL(process.argv[1]).href;
}
