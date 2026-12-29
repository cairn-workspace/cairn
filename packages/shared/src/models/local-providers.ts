import { z } from 'zod';
import { type ProviderApi, providerApiSchema } from './provider.js';
import { PROVIDER_PRESET_DEFAULTS } from './provider-preset-data.js';
import { PROVIDER_PRESET_LABELS } from './provider-preset-labels.js';

export type LocalProviderSource = 'opencode' | 'pi';

export type LocalProviderState = 'ready' | 'key-only' | 'needs-key' | 'needs-login' | 'unsupported';

export interface LocalProvider {
  source: LocalProviderSource;
  providerId: string;
  label: string;
  api: ProviderApi | null;
  baseUrl: string;
  authHeader: boolean;
  models: { id: string; name: string }[];
  state: LocalProviderState;
}

export interface LocalProviderImport extends LocalProvider {
  apiKey: string;
}

export interface LocalProviderFiles {
  opencode?: { auth?: unknown } | null;
  pi?: { auth?: unknown; models?: unknown } | null;
}

const modelSchema = z.object({ id: z.string().min(1), name: z.string().optional() });

const providerSchema = z.object({
  name: z.string().optional(),
  api: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  authHeader: z.boolean().optional(),
  models: z.array(z.unknown()).optional(),
});

const modelsFileSchema = z.object({ providers: z.record(z.string(), z.unknown()) });

const credentialSchema = z.object({ type: z.string(), key: z.string().optional() });

type Credential = z.infer<typeof credentialSchema>;

const ENV_REFERENCE = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_])/;

function literalKey(value: string | undefined): string | null {
  if (value === undefined || value === '' || value.startsWith('!')) return null;
  const unescaped = value.replaceAll('$$', '\u0000').replaceAll('$!', '!');
  if (ENV_REFERENCE.test(unescaped)) return null;
  return unescaped.replaceAll('\u0000', '$');
}

function credentialsOf(auth: unknown): Map<string, Credential> {
  const credentials = new Map<string, Credential>();
  if (auth === null || typeof auth !== 'object') return credentials;
  for (const [id, raw] of Object.entries(auth)) {
    const parsed = credentialSchema.safeParse(raw);
    if (parsed.success) credentials.set(id, parsed.data);
  }
  return credentials;
}

function httpUrl(value: string | undefined): string | null {
  if (value === undefined) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null;
  } catch {
    return null;
  }
}

function presetLabel(providerId: string): string {
  return PROVIDER_PRESET_LABELS[providerId as keyof typeof PROVIDER_PRESET_LABELS] ?? providerId;
}

function isLogin(credential: Credential | undefined): boolean {
  return credential?.type === 'oauth';
}

function credentialKey(credential: Credential | undefined): string | null {
  return credential?.type === 'api' || credential?.type === 'api_key'
    ? literalKey(credential.key)
    : null;
}

function presetMetadata(providerId: string) {
  const preset = PROVIDER_PRESET_DEFAULTS[providerId];
  if (preset === undefined) return null;
  return {
    label: presetLabel(providerId),
    api: preset.api,
    baseUrl: preset.baseUrl,
    authHeader: preset.authHeader,
    models: preset.models.map((model) => ({ id: model.id, name: model.name })),
  };
}

interface Entry {
  provider: LocalProvider;
  key: string | null;
}

function credentialEntry(
  source: LocalProviderSource,
  providerId: string,
  credential: Credential,
): Entry {
  const preset = presetMetadata(providerId);
  const login = isLogin(credential);
  const key = login ? null : credentialKey(credential);
  const state: LocalProviderState = login
    ? 'needs-login'
    : preset !== null
      ? key === null
        ? 'needs-key'
        : 'ready'
      : key === null
        ? 'unsupported'
        : 'key-only';
  return {
    provider: {
      source,
      providerId,
      label: preset?.label ?? providerId,
      api: preset?.api ?? null,
      baseUrl: preset?.baseUrl ?? '',
      authHeader: preset?.authHeader ?? false,
      models: preset?.models ?? [],
      state,
    },
    key: state === 'ready' || state === 'key-only' ? key : null,
  };
}

function piConfiguredEntries(models: unknown, auth: unknown): Entry[] {
  const credentials = credentialsOf(auth);
  const file = modelsFileSchema.safeParse(models);
  if (!file.success) return [];
  const out: Entry[] = [];
  for (const [providerId, raw] of Object.entries(file.data.providers)) {
    const parsed = providerSchema.safeParse(raw);
    if (!parsed.success) continue;
    const config = parsed.data;
    const preset = presetMetadata(providerId);
    const api = providerApiSchema.safeParse(config.api);
    const baseUrl = httpUrl(config.baseUrl) ?? preset?.baseUrl ?? null;
    const configuredModels = (config.models ?? []).flatMap((model) => {
      const row = modelSchema.safeParse(model);
      return row.success ? [{ id: row.data.id, name: row.data.name ?? row.data.id }] : [];
    });
    const providerModels = configuredModels.length > 0 ? configuredModels : (preset?.models ?? []);
    const credential = credentials.get(providerId);
    const login = isLogin(credential);
    const key = login ? null : (credentialKey(credential) ?? literalKey(config.apiKey));
    const effectiveApi = api.success ? api.data : (preset?.api ?? null);
    const state: LocalProviderState = login
      ? 'needs-login'
      : effectiveApi === null || baseUrl === null || providerModels.length === 0
        ? 'unsupported'
        : key === null
          ? 'needs-key'
          : 'ready';
    out.push({
      provider: {
        source: 'pi',
        providerId,
        label: config.name ?? preset?.label ?? providerId,
        api: effectiveApi,
        baseUrl: baseUrl ?? '',
        authHeader: config.authHeader ?? preset?.authHeader ?? false,
        models: providerModels,
        state,
      },
      key: state === 'ready' ? key : null,
    });
  }
  return out;
}

function entries(files: LocalProviderFiles): Entry[] {
  const out: Entry[] = [];
  const seen = new Set<string>();
  const add = (entry: Entry) => {
    if (seen.has(entry.provider.providerId)) return;
    seen.add(entry.provider.providerId);
    out.push(entry);
  };
  for (const [providerId, credential] of credentialsOf(files.opencode?.auth)) {
    add(credentialEntry('opencode', providerId, credential));
  }
  const piModels = files.pi?.models;
  const piAuth = files.pi?.auth;
  for (const entry of piConfiguredEntries(piModels, piAuth)) add(entry);
  for (const [providerId, credential] of credentialsOf(piAuth)) {
    add(credentialEntry('pi', providerId, credential));
  }
  return out;
}

export function localProviders(files: LocalProviderFiles): LocalProvider[] {
  return entries(files).map((entry) => entry.provider);
}

export function localProviderImports(
  files: LocalProviderFiles,
  providerIds: readonly string[],
): LocalProviderImport[] {
  return entries(files).flatMap(({ provider, key }) =>
    key !== null && providerIds.includes(provider.providerId) ? [{ ...provider, apiKey: key }] : [],
  );
}
