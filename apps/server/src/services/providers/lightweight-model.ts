/**
 * Runtime-neutral lightweight model client for OAR handoff summaries.
 *
 * The previous implementation reused the Coordinator runtime's model client
 * and summarizer, which pulled the pi harness into the OAR handoff path. Only
 * the pi-ai model SDK is needed to build a provider, call `completeSimple`,
 * and emit the summary span.
 */
import { extractTextBlocks, type ProviderConfig, thrownErrorText } from '@cairn/shared';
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
import { emitSummaryCallSpan } from '../../runtime-otel.js';
import { type KeyResolver, stepProvider } from './provider-catalog.js';

export type ResponseObserver = (response: ProviderResponse, model: Model<Api>) => void;

export interface LightweightModels {
  models: MutableModels;
  useProvider(config: ProviderConfig, resolveKey: KeyResolver, observe?: ResponseObserver): void;
}

/**
 * Minimal model client for one-shot summaries: register a provider with a
 * runtime-resolved key and observe its HTTP responses (e.g. Claude quota
 * notices) without any Coordinator harness behavior.
 */
export function createLightweightModels(): LightweightModels {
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

export interface ModelRef {
  provider: string;
  modelId: string;
  thinkingLevel?: ModelThinkingLevel | null;
}

export type Summarize = (prompt: string) => Promise<string>;

export interface SummaryScope {
  stage?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Scrubs secrets out of span diagnostics; the returned text is never altered. */
  scrub?: (message: string) => string;
}

const SUMMARY_SYSTEM_PROMPT = "You are Cairn's Coordinator summarization step.";

/** Reject model answers that are actually a memory-pass payload. */
export function compactionSummaryText(content: string): string {
  const text = content.trim();
  const fenced = /^```\w*\n([\s\S]*?)\n```$/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  if (body === '') throw new Error('compaction summary is empty');
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if ('edits' in record || 'dropFiles' in record || 'memories' in record || 'used' in record)
        throw new Error('compaction summary is a memory-pass answer, not a summary');
    }
  } catch (error) {
    if (error instanceof SyntaxError) return body;
    throw error;
  }
  return body;
}

/**
 * Same contract as the Coordinator compaction summarizer (low reasoning by
 * default, explicit thinking level honored, `off` omits reasoning), but
 * reports through the standalone OTel span instead of the pi harness.
 */
export function summarizerFor(
  models: Pick<Models, 'getModel' | 'completeSimple'>,
  ref: ModelRef | null,
  scope: SummaryScope = {},
): Summarize {
  const model = ref === null ? undefined : models.getModel(ref.provider, ref.modelId);
  if (model === undefined) {
    throw new Error(`summary model ${ref?.provider}/${ref?.modelId} is not available`);
  }
  const reasoning = ref?.thinkingLevel ?? 'low';
  const stage = scope.stage ?? 'oar-handoff';
  return async (prompt) => {
    const startMs = Date.now();
    let reply: AssistantMessage | undefined;
    let failure: unknown;
    let httpStatus: number | undefined;
    const request: Context = {
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
    };
    try {
      reply = await models.completeSimple(model, request, {
        ...(reasoning === 'off' ? {} : { reasoning }),
        ...(scope.timeoutMs === undefined ? {} : { timeoutMs: scope.timeoutMs }),
        ...(scope.signal === undefined ? {} : { signal: scope.signal }),
        onResponse: (response) => {
          httpStatus = response.status;
        },
      });
      if (reply.stopReason !== 'stop') {
        throw new Error(`summary request ended ${reply.stopReason}: ${reply.errorMessage ?? ''}`);
      }
      return compactionSummaryText(extractTextBlocks(reply.content));
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const scrub = (text: string) => scope.scrub?.(text) ?? text;
      emitSummaryCallSpan({
        stage,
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
  };
}
