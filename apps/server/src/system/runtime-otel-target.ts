import { type OtlpTarget, otelConfigEnv, parseOtlpTarget } from '@cairn/shared/otel';

const SCORES_SOURCE_PATH = '/api/public/otel/v1/traces';

function tracingManagedByEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(otelConfigEnv(env).CAIRN_OTEL_ENDPOINT);
}

export function runtimeTarget(env: NodeJS.ProcessEnv = process.env): OtlpTarget | null {
  try {
    return parseOtlpTarget(otelConfigEnv(env));
  } catch {
    return null;
  }
}

function scoresSource(env: NodeJS.ProcessEnv): OtlpTarget | null {
  const resolved = otelConfigEnv(env);
  const endpoint = resolved.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (tracingManagedByEnvironment(env) || endpoint === undefined) return runtimeTarget(env);
  const headers = resolved.OTEL_EXPORTER_OTLP_HEADERS;
  try {
    return parseOtlpTarget({
      CAIRN_OTEL_ENDPOINT: endpoint,
      ...(headers !== undefined ? { CAIRN_OTEL_HEADERS: headers } : {}),
    });
  } catch {
    return null;
  }
}

export function langfuseScoresTarget(
  env: NodeJS.ProcessEnv,
): { url: string; authorization?: string } | null {
  const target = scoresSource(env);
  if (target === null) return null;
  const pathname = target.url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith(SCORES_SOURCE_PATH)) return null;
  const basePath = pathname.slice(0, -SCORES_SOURCE_PATH.length);
  const url = `${target.url.origin}${basePath}/api/public/scores`;
  return target.headers.authorization !== undefined
    ? { url, authorization: target.headers.authorization }
    : { url };
}
