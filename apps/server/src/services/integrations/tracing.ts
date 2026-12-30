import {
  langfuseBaseAddress,
  redactSecrets,
  type SecretBox,
  sameTracingHost,
  TRACING_CONFIG_SECRET,
  TRACING_KEY_SECRET,
  type TracingConnection,
  type TracingSettings,
  type TracingTestResponse,
  type TracingUpdateBody,
  thrownErrorText,
  tracingEndpoint,
  tracingServiceSchema,
} from '@cairn/shared';
import { type OtlpTarget, OtlpTargetConfigError, parseOtlpTarget } from '@cairn/shared/otel';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { HttpError } from '../../lib/errors.js';
import {
  lastDeliveryTo,
  runtimeTarget,
  tracingManagedByEnvironment,
} from '../../system/runtime-otel-target.js';
import { readTeamSecretValue, removeTeamSecret, upsertTeamSecret } from './team-secret-values.js';

const TEST_TIMEOUT_MS = 8_000;
const DETAIL_MAX_CHARS = 300;

export interface TracingDeps {
  readonly db: Db;
  readonly box: SecretBox;
}

const storedSchema = z.object({
  enabled: z.boolean(),
  service: tracingServiceSchema,
  address: z.string(),
  publicKey: z.string().nullable(),
});
type StoredTracing = z.infer<typeof storedSchema>;

function readStored(deps: TracingDeps, teamId: string): StoredTracing | null {
  const raw = readTeamSecretValue(deps, teamId, TRACING_CONFIG_SECRET);
  if (raw === null) return null;
  try {
    return storedSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeStored(deps: TracingDeps, teamId: string, stored: StoredTracing): void {
  upsertTeamSecret(
    deps,
    teamId,
    TRACING_CONFIG_SECRET,
    JSON.stringify(stored),
    'Where traces are sent',
  );
}

function targetOf(
  connection: Pick<StoredTracing, 'service' | 'address' | 'publicKey'>,
  key: string | null,
): OtlpTarget {
  const headers =
    connection.service === 'langfuse'
      ? `authorization=Basic ${Buffer.from(`${connection.publicKey ?? ''}:${key ?? ''}`).toString('base64')}`
      : (key ?? '');
  const target = parseOtlpTarget({
    CAIRN_OTEL_ENDPOINT: tracingEndpoint(connection.service, connection.address),
    CAIRN_OTEL_HEADERS: headers,
  });
  if (target === null) throw new OtlpTargetConfigError('the address is missing');
  return target;
}

function resolveConnection(
  deps: TracingDeps,
  teamId: string,
  input: TracingConnection,
): { stored: Omit<StoredTracing, 'enabled'>; key: string | null; target: OtlpTarget } {
  if (!URL.canParse(input.address) || !/^https?:$/.test(new URL(input.address).protocol)) {
    throw new HttpError(400, 'the address must start with http:// or https://', 'address');
  }
  const url = new URL(input.address);
  if (url.username !== '' || url.password !== '') {
    throw new HttpError(400, 'keys belong in the key field, not in the address', 'address');
  }
  const before = readStored(deps, teamId);
  const typed = input.key !== undefined && input.key !== '' ? input.key : null;
  const kept =
    before?.service === input.service && sameTracingHost(before.address, input.address)
      ? readTeamSecretValue(deps, teamId, TRACING_KEY_SECRET)
      : null;
  const key = typed ?? kept;
  if (input.service === 'langfuse' && (key === null || !input.publicKey)) {
    throw new HttpError(400, 'Langfuse needs a public key and a secret key', 'key');
  }
  const stored = {
    service: input.service,
    address: input.service === 'langfuse' ? langfuseBaseAddress(input.address) : input.address,
    publicKey: input.service === 'langfuse' ? (input.publicKey ?? null) : null,
  };
  try {
    return { stored, key, target: targetOf(stored, key) };
  } catch (error) {
    if (!(error instanceof OtlpTargetConfigError)) throw error;
    throw new HttpError(400, 'headers must look like name=value,name=value', 'key');
  }
}

export function storedTracingTarget(deps: TracingDeps, teamId: string): OtlpTarget | null {
  const stored = readStored(deps, teamId);
  if (stored === null || !stored.enabled) return null;
  try {
    return targetOf(stored, readTeamSecretValue(deps, teamId, TRACING_KEY_SECRET));
  } catch {
    return null;
  }
}

function addressOfEnvironment(target: OtlpTarget | null): string | null {
  return target === null ? null : target.url.href.replace(/\/v1\/traces$/, '');
}

export function readTracingSettings(
  deps: TracingDeps,
  teamId: string,
  env: NodeJS.ProcessEnv = process.env,
): TracingSettings {
  if (tracingManagedByEnvironment(env)) {
    const target = runtimeTarget(env);
    const address = addressOfEnvironment(target);
    const langfuse = address?.endsWith('/api/public/otel') === true;
    return {
      managedByEnvironment: true,
      enabled: target !== null,
      service: langfuse ? 'langfuse' : 'otlp',
      address: langfuse && address !== null ? langfuseBaseAddress(address) : address,
      publicKey: null,
      hasKey: Object.keys(target?.headers ?? {}).length > 0,
      headerNames: [],
      lastDelivery: lastDeliveryTo(target),
    };
  }
  const stored = readStored(deps, teamId);
  const key = stored === null ? null : readTeamSecretValue(deps, teamId, TRACING_KEY_SECRET);
  return {
    managedByEnvironment: false,
    enabled: stored?.enabled ?? false,
    service: stored?.service ?? 'langfuse',
    address: stored?.address ?? null,
    publicKey: stored?.publicKey ?? null,
    hasKey: key !== null,
    headerNames:
      stored?.service === 'otlp' && key !== null ? Object.keys(targetOf(stored, key).headers) : [],
    lastDelivery: lastDeliveryTo(storedTracingTarget(deps, teamId)),
  };
}

export function saveTracingSettings(
  deps: TracingDeps,
  teamId: string,
  input: TracingUpdateBody,
  env: NodeJS.ProcessEnv = process.env,
): TracingSettings {
  if (tracingManagedByEnvironment(env)) {
    throw new HttpError(409, 'tracing is set by CAIRN_OTEL_ENDPOINT on the server', 'environment');
  }
  if (input.connection === null) {
    removeTeamSecret(deps, teamId, TRACING_CONFIG_SECRET);
    removeTeamSecret(deps, teamId, TRACING_KEY_SECRET);
    return readTracingSettings(deps, teamId, env);
  }
  const enabled = input.enabled ?? readStored(deps, teamId)?.enabled ?? false;
  if (input.connection !== undefined) {
    const { stored, key } = resolveConnection(deps, teamId, input.connection);
    if (key === null) removeTeamSecret(deps, teamId, TRACING_KEY_SECRET);
    else upsertTeamSecret(deps, teamId, TRACING_KEY_SECRET, key, 'Key of the tracing service');
    writeStored(deps, teamId, { ...stored, enabled });
    return readTracingSettings(deps, teamId, env);
  }
  const stored = readStored(deps, teamId);
  if (stored === null) throw new HttpError(400, 'connect a tracing service first', 'address');
  writeStored(deps, teamId, { ...stored, enabled });
  return readTracingSettings(deps, teamId, env);
}

const shortDetail = (text: string) => String(redactSecrets(text).value).slice(0, DETAIL_MAX_CHARS);

async function langfuseProjectName(
  address: string,
  headers: Record<string, string>,
): Promise<string | undefined> {
  const answer = await fetch(`${address}/api/public/projects`, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
  });
  if (!answer.ok) return undefined;
  const parsed = z
    .object({ data: z.array(z.object({ name: z.string() })) })
    .safeParse(await answer.json());
  return parsed.data?.data[0]?.name;
}

export async function testTracingConnection(
  deps: TracingDeps,
  teamId: string,
  input: TracingConnection,
): Promise<TracingTestResponse> {
  const { stored, target } = resolveConnection(deps, teamId, input);
  const startedAt = Date.now();
  const spent = () => Date.now() - startedAt;
  try {
    const answer = await fetch(target.url.href, {
      method: 'POST',
      headers: { ...target.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ resourceSpans: [] }),
      redirect: 'error',
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (!answer.ok) {
      const refused = answer.status === 401 || answer.status === 403;
      return {
        ok: false,
        latencyMs: spent(),
        problem: refused ? 'refused' : 'answer',
        detail: shortDetail(`HTTP ${answer.status} ${await answer.text()}`.trim()),
      };
    }
    await answer.arrayBuffer();
    const latencyMs = spent();
    const projectName =
      stored.service === 'langfuse'
        ? await langfuseProjectName(stored.address, target.headers).catch(() => undefined)
        : undefined;
    return { ok: true, latencyMs, ...(projectName !== undefined ? { projectName } : {}) };
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    return {
      ok: false,
      latencyMs: spent(),
      problem: 'unreachable',
      detail: shortDetail(thrownErrorText(cause)),
    };
  }
}
