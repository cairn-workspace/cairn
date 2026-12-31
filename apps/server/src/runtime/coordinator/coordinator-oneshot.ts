import {
  accountVendorOfHarnessRuntime,
  extractTextBlocks,
  type ProviderConfig,
  parseStoredCapabilities,
  type SecretBox,
  thinkingLevelSchema,
  thrownErrorText,
} from '@cairn/shared';
import {
  type Api,
  type AssistantMessage,
  type Context,
  InMemoryCredentialStore,
  type Model,
  type ModelThinkingLevel,
  type ProviderResponse,
} from '@earendil-works/pi-ai';
import { createModels, type Models, type MutableModels } from '@earendil-works/pi-ai/models';
import { sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { type KeyResolver, stepProvider } from '../../accounts/providers/provider-catalog.js';
import { upsertTokenUsageWithCost } from '../../accounts/providers/token-usage-cost.js';
import type { Db } from '../../db/client.js';
import { chiefTurnUsage } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { isRunnerVendorAccountUsable } from '../../machines/runner-account-eligibility.js';
import { SUMMARY_SYSTEM_PROMPT } from '../../prompts/summary.js';
import { uncachedTokenTotals } from '../../runtime/oar/oar-token-totals.js';
import { harnessRuntimeForTeamProvider } from '../../runtime/tasks/dispatch-eligibility.js';
import { emitSummaryCallSpan } from '../../system/runtime-otel.js';
import { localMachineRow } from './coordinator-account.js';
import { coordinatorRoute } from './coordinator-route.js';
import { routeOf } from './credentials.js';
import { providerBinding } from './provider-binding.js';

export type CoordinatorOneShotPurpose =
  | 'autodream'
  | 'compaction-summary'
  | 'oar-handoff'
  | 'btw'
  | 'favorite-role-note'
  | 'organize-top-models';

export interface OneShotTokenUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly costUsd?: number;
}

export interface OarOneShotRequest {
  readonly teamId: string;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
  readonly purpose: CoordinatorOneShotPurpose;
  readonly runtime: string;
  readonly provider: string;
  readonly modelId: string;
  readonly thinkingLevel: string | null;
  readonly systemPrompt?: string;
  readonly prompt: string;
  readonly timeoutMs?: number;
}

export interface OarOneShotOutput {
  readonly text: string;
  readonly accountId?: string;
  readonly usage?: OneShotTokenUsage;
}

export type OarOneShotExecutor = (req: OarOneShotRequest) => Promise<OarOneShotOutput | null>;

export interface CoordinatorOneShotDeps {
  readonly db: Db;
  readonly box?: SecretBox | undefined;
  readonly oarOneShot?: OarOneShotExecutor | undefined;
  readonly logger?: Pick<Logger, 'warn'> | undefined;
  readonly now?: (() => number) | undefined;
}

export interface CoordinatorOneShotRequest {
  readonly teamId: string;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
  readonly purpose: CoordinatorOneShotPurpose;
  readonly systemPrompt?: string;
  readonly prompt: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly reasoning?: ModelThinkingLevel | 'off' | null;
  readonly validateCompactionSummary?: boolean;
}

export type CoordinatorOneShotResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly provider: string;
      readonly modelId: string;
      readonly runtime: string;
      readonly usage?: OneShotTokenUsage;
    }
  | {
      readonly ok: false;
      readonly reason: 'no_model' | 'quota_exhausted' | 'unavailable' | 'failed';
      readonly error: string;
    };

export type ResponseObserver = (response: ProviderResponse, model: Model<Api>) => void;

export interface DirectOneShotModels {
  models: MutableModels;
  useProvider(config: ProviderConfig, resolveKey: KeyResolver, observe?: ResponseObserver): void;
}

export function createDirectOneShotModels(): DirectOneShotModels {
  const models = createModels({ credentials: new InMemoryCredentialStore() });
  const observers = new Map<string, ResponseObserver>();
  const baseCompleteSimple = models.completeSimple.bind(models);
  models.completeSimple = (model, context, options) => {
    const observe = observers.get(model.provider);
    if (observe === undefined) return baseCompleteSimple(model, context, options);
    const incoming = options?.onResponse;
    return baseCompleteSimple(model, context, {
      ...options,
      onResponse: async (response, responseModel) => {
        await incoming?.(response, responseModel);
        observe(response, responseModel);
      },
    });
  };
  return {
    models,
    useProvider: (config, resolveKey, observe) => {
      if (observe === undefined) observers.delete(config.providerId);
      else observers.set(config.providerId, observe);
      const provider = stepProvider(config, resolveKey);
      if (provider !== null) models.setProvider(provider);
    },
  };
}

export function compactionSummaryText(content: string): string {
  const text = content.trim();
  const fenced = /^```\w*\n([\s\S]*?)\n```$/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  if (body === '') throw new Error('compaction summary is empty');
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if ('edits' in record || 'dropFiles' in record || 'memories' in record || 'used' in record) {
        throw new Error('compaction summary is a memory-pass answer, not a summary');
      }
    }
  } catch (error) {
    if (error instanceof SyntaxError) return body;
    throw error;
  }
  return body;
}

export function isCoordinatorAccountExhausted(
  db: Db,
  teamId: string,
  runtime: string,
  modelId: string,
  now: number = nowMs(),
): boolean {
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor === null) return false;
  const row = localMachineRow(db, teamId, vendor);
  const pool = parseStoredCapabilities(row?.capabilities)?.accounts?.[vendor];
  if (pool === undefined || pool.accounts.length === 0) return false;
  const active = pool.accounts.find((a) => a.id === pool.activeAccountId) ?? pool.accounts[0];
  if (active === undefined) return false;
  return !isRunnerVendorAccountUsable(active, now, { vendor, model: modelId });
}

export function recordChiefTurnUsageDelta(
  db: Db,
  input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly stepId: string;
    readonly model: string;
    readonly accountId?: string;
    readonly usage: OneShotTokenUsage;
    readonly now?: number;
  },
): void {
  const totals = uncachedTokenTotals({
    input: input.usage.input,
    output: input.usage.output,
    cacheRead: input.usage.cacheRead ?? 0,
    cacheWrite: input.usage.cacheWrite ?? 0,
  });
  const deltaIn = Math.max(0, totals.input);
  const deltaOut = Math.max(0, totals.output);
  const deltaCr = Math.max(0, totals.cacheRead);
  const deltaCw = Math.max(0, totals.cacheWrite);
  if (deltaIn + deltaOut + deltaCr + deltaCw === 0) return;
  const ts = input.now ?? nowMs();
  const { threadId, stepId } = input;
  const accountId = input.accountId ?? '';
  upsertTokenUsageWithCost(db, {
    buildId: threadId,
    teamId: input.teamId,
    model: input.model,
    accountId,
    delta: { input: deltaIn, output: deltaOut, cacheRead: deltaCr, cacheWrite: deltaCw },
  });
  db.insert(chiefTurnUsage)
    .values({
      stepId,
      threadId,
      model: input.model,
      accountId,
      input: deltaIn,
      output: deltaOut,
      cacheRead: deltaCr,
      cacheWrite: deltaCw,
      cacheWrite1h: 0,
      ttftMs: null,
      contextTokens: null,
      contextWindow: null,
      compactAt: null,
      createdAt: ts,
      firstReportAt: ts,
    })
    .onConflictDoUpdate({
      target: [chiefTurnUsage.stepId, chiefTurnUsage.model, chiefTurnUsage.accountId],
      set: {
        input: sql`${chiefTurnUsage.input} + ${deltaIn}`,
        output: sql`${chiefTurnUsage.output} + ${deltaOut}`,
        cacheRead: sql`${chiefTurnUsage.cacheRead} + ${deltaCr}`,
        cacheWrite: sql`${chiefTurnUsage.cacheWrite} + ${deltaCw}`,
        createdAt: ts,
      },
    })
    .run();
}

export function recordOneShotUsage(
  db: Db,
  input: {
    readonly teamId: string;
    readonly threadId?: string | null;
    readonly purpose: CoordinatorOneShotPurpose;
    readonly model: string;
    readonly accountId?: string;
    readonly usage: OneShotTokenUsage;
    readonly now?: number;
  },
): void {
  recordChiefTurnUsageDelta(db, {
    teamId: input.teamId,
    threadId: input.threadId ?? `oneshot:${input.teamId}:${input.purpose}`,
    stepId: `oneshot:${input.purpose}:${newRecordId()}`,
    model: input.model,
    accountId: input.accountId,
    usage: input.usage,
    now: input.now,
  });
}

export async function runDirectOneShot(
  models: Pick<Models, 'getModel' | 'completeSimple'>,
  ref: { provider: string; modelId: string; thinkingLevel?: ModelThinkingLevel | null },
  options: {
    prompt: string;
    systemPrompt?: string;
    stage: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    scrub?: (message: string) => string;
    validateCompactionSummary?: boolean;
  },
): Promise<{ text: string; usage?: OneShotTokenUsage }> {
  const model = models.getModel(ref.provider, ref.modelId);
  if (model === undefined) {
    throw new Error(`coordinator one-shot model ${ref.provider}/${ref.modelId} is not available`);
  }
  const reasoning = ref.thinkingLevel ?? 'low';
  const startMs = Date.now();
  let reply: AssistantMessage | undefined;
  let failure: unknown;
  let httpStatus: number | undefined;
  const request: Context = {
    systemPrompt: options.systemPrompt ?? SUMMARY_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: options.prompt, timestamp: Date.now() }],
  };
  try {
    reply = await models.completeSimple(model, request, {
      ...(reasoning === 'off' ? {} : { reasoning }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onResponse: (response) => {
        httpStatus = response.status;
      },
    });
    if (reply.stopReason !== 'stop') {
      throw new Error(`one-shot request ended ${reply.stopReason}: ${reply.errorMessage ?? ''}`);
    }
    const rawText = extractTextBlocks(reply.content);
    const text = options.validateCompactionSummary
      ? compactionSummaryText(rawText)
      : rawText.trim();
    const u = reply.usage;
    const usage: OneShotTokenUsage | undefined =
      u !== undefined
        ? {
            input: u.input ?? 0,
            output: u.output ?? 0,
            cacheRead: u.cacheRead ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            ...(u.cost?.total !== undefined ? { costUsd: u.cost.total } : {}),
          }
        : undefined;
    return { text, ...(usage !== undefined ? { usage } : {}) };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const scrub = (text: string) => options.scrub?.(text) ?? text;
    emitSummaryCallSpan({
      stage: options.stage,
      provider: model.provider,
      model: model.id,
      startMs,
      endMs: Date.now(),
      ...(reply === undefined
        ? {}
        : {
            finishReason: reply.stopReason,
            usage: reply.usage,
            costUsd: reply.usage?.cost?.total,
          }),
      ...(failure === undefined
        ? {}
        : {
            errorMessage: scrub(thrownErrorText(failure)),
            errorClass: scrub(failure instanceof Error ? failure.name : typeof failure),
          }),
      ...(httpStatus === undefined ? {} : { httpStatus }),
    });
  }
}

export async function runCoordinatorOneShot(
  deps: CoordinatorOneShotDeps,
  req: CoordinatorOneShotRequest,
): Promise<CoordinatorOneShotResult> {
  const now = deps.now ? deps.now() : nowMs();
  const rule = coordinatorRoute(deps.db, req.teamId, req.projectId ?? null, req.threadId ?? null);
  if (rule === null) {
    return { ok: false, reason: 'no_model', error: 'no coordinator default model configured' };
  }
  const runtime = harnessRuntimeForTeamProvider(deps.db, req.teamId, rule.provider);
  if (isCoordinatorAccountExhausted(deps.db, req.teamId, runtime, rule.modelId, now)) {
    return {
      ok: false,
      reason: 'quota_exhausted',
      error: `coordinator default account for ${runtime} is quota-exhausted`,
    };
  }
  const modelLabel = `${rule.provider}/${rule.modelId}`;
  if (runtime !== 'pi') {
    if (deps.oarOneShot === undefined) {
      return {
        ok: false,
        reason: 'unavailable',
        error: `OAR one-shot runner unavailable for runtime ${runtime}`,
      };
    }
    try {
      const out = await deps.oarOneShot({
        teamId: req.teamId,
        projectId: req.projectId ?? null,
        threadId: req.threadId ?? null,
        purpose: req.purpose,
        runtime,
        provider: rule.provider,
        modelId: rule.modelId,
        thinkingLevel: rule.thinkingLevel ?? null,
        ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
        prompt: req.prompt,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });
      if (out === null || out.text.trim() === '') {
        return { ok: false, reason: 'failed', error: 'OAR one-shot returned empty response' };
      }
      const text = req.validateCompactionSummary
        ? compactionSummaryText(out.text)
        : out.text.trim();
      if (out.usage !== undefined) {
        recordOneShotUsage(deps.db, {
          teamId: req.teamId,
          threadId: req.threadId ?? null,
          purpose: req.purpose,
          model: modelLabel,
          ...(out.accountId !== undefined ? { accountId: out.accountId } : {}),
          usage: out.usage,
          now,
        });
      }
      return {
        ok: true,
        text,
        provider: rule.provider,
        modelId: rule.modelId,
        runtime,
        ...(out.usage !== undefined ? { usage: out.usage } : {}),
      };
    } catch (error) {
      return { ok: false, reason: 'failed', error: thrownErrorText(error) };
    }
  }
  if (deps.box === undefined) {
    return { ok: false, reason: 'unavailable', error: 'secret box unavailable for HTTP provider' };
  }
  const route = routeOf(
    { db: deps.db, box: deps.box },
    req.teamId,
    rule.provider,
    rule.modelId,
    rule.thinkingLevel ?? null,
  );
  if (route === null) {
    return { ok: false, reason: 'no_model', error: `provider ${rule.provider} unavailable` };
  }
  try {
    const binding = providerBinding({ db: deps.db, box: deps.box }, req.teamId, route);
    const models = createDirectOneShotModels();
    const keys = new Set<string>();
    models.useProvider(
      binding.config,
      async () => {
        const key = await binding.resolveKey();
        if (key) keys.add(key);
        return key;
      },
      binding.observe,
    );
    const parsedThinking =
      req.reasoning !== undefined
        ? req.reasoning === 'off'
          ? ('off' as const)
          : req.reasoning
        : (() => {
            const p = thinkingLevelSchema.safeParse(route.thinkingLevel);
            return p.success ? p.data : null;
          })();
    const out = await runDirectOneShot(
      models.models,
      {
        provider: route.provider,
        modelId: route.modelId,
        ...(parsedThinking !== null ? { thinkingLevel: parsedThinking } : { thinkingLevel: null }),
      },
      {
        prompt: req.prompt,
        ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
        stage: req.purpose,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        ...(req.validateCompactionSummary !== undefined
          ? { validateCompactionSummary: req.validateCompactionSummary }
          : {}),
        scrub: (message) => {
          let result = message;
          for (const key of keys) {
            if (key.length > 0) result = result.split(key).join('[redacted]');
          }
          return result;
        },
      },
    );
    if (out.usage !== undefined) {
      recordOneShotUsage(deps.db, {
        teamId: req.teamId,
        threadId: req.threadId ?? null,
        purpose: req.purpose,
        model: modelLabel,
        usage: out.usage,
        now,
      });
    }
    return {
      ok: true,
      text: out.text,
      provider: route.provider,
      modelId: route.modelId,
      runtime,
      ...(out.usage !== undefined ? { usage: out.usage } : {}),
    };
  } catch (error) {
    return { ok: false, reason: 'failed', error: thrownErrorText(error) };
  }
}
