import {
  PROVIDER_PRESET_DEFAULTS,
  type ProbeProviderModelsRequest,
  type ProbeProviderModelsResult,
  probeProviderModelsResultSchema,
} from '@cairn/shared';
import { fetchUpstreamModels, redactedUpstreamDetail } from './upstream-models.js';

type ProbeDeps = {
  fetch: typeof globalThis.fetch;
  timeoutMs?: number;
};

function isListless(failure: string): boolean {
  return failure === 'not-found' || failure === 'invalid';
}

function presetModels(providerId: string): { id: string; name: string }[] {
  return (PROVIDER_PRESET_DEFAULTS[providerId]?.models ?? []).map((model) => ({
    id: model.id,
    name: model.name,
  }));
}

export async function probeProviderModels(
  deps: ProbeDeps,
  input: ProbeProviderModelsRequest,
): Promise<ProbeProviderModelsResult> {
  let errorBody: string | null = null;
  const recording: typeof globalThis.fetch = async (url, init) => {
    const response = await deps.fetch(url, init);
    if (response.status >= 400) {
      errorBody = await response
        .clone()
        .text()
        .catch(() => null);
    }
    return response;
  };
  const normalizedKey =
    typeof input.apiKey === 'string' && input.apiKey.trim() !== '' ? input.apiKey.trim() : null;
  const listed = await fetchUpstreamModels({
    fetch: recording,
    timeoutMs: deps.timeoutMs ?? 10_000,
    baseUrl: input.baseUrl.trim(),
    api: input.api,
    authHeader: input.authHeader ?? true,
    apiKey: normalizedKey,
  });
  const detail = redactedUpstreamDetail(
    errorBody ?? '',
    normalizedKey === null ? [] : [normalizedKey],
  );
  if (listed.ok) return { status: 'ok', models: listed.models, detail };
  const known = presetModels(input.providerId);
  const listless =
    isListless(listed.failure) ||
    (listed.failure === 'upstream' &&
      listed.httpStatus !== null &&
      (listed.httpStatus === 405 || listed.httpStatus === 501));
  const result: ProbeProviderModelsResult =
    known.length > 0 && listless
      ? {
          status: 'fallback',
          failure: listed.failure,
          httpStatus: listed.httpStatus,
          models: known,
          detail,
        }
      : {
          status: 'failed',
          failure: listed.failure,
          httpStatus: listed.httpStatus,
          detail,
        };
  return probeProviderModelsResultSchema.parse(result);
}
