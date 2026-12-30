import { z } from 'zod';
import { isLoopbackHost } from '../tools/loopback.js';
import { DEVICE_TOKEN_PREFIX } from '../tools/remote-access.js';
import { hostTransportEndpointSchema } from './e2ee-relay/transport-race.js';

export const LOCAL_HOST_ID = 'local';
export const HOST_FILE_NAME = 'cairn-host.json';

const DEVICE_TOKEN_PATTERN = new RegExp(`${DEVICE_TOKEN_PREFIX}[A-Za-z0-9._-]+`, 'g');

export const remoteHostSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  url: z.string().min(1),
  environmentId: z.string().min(1).optional(),
  endpoints: z.array(hostTransportEndpointSchema).optional(),
});
export type RemoteHost = z.infer<typeof remoteHostSchema>;

export const persistedHostsSchema = z.object({
  activeId: z.string().default(LOCAL_HOST_ID),
  remotes: z.array(remoteHostSchema).default([]),
  deviceTokens: z.record(z.string(), z.string()).default({}),
  envDeviceTokens: z.record(z.string(), z.string()).default({}),
});
export type PersistedHosts = z.infer<typeof persistedHostsSchema>;

export const hostConnectionSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['local', 'remote']),
  name: z.string(),
  url: z.string().nullable(),
});
export type HostConnection = z.infer<typeof hostConnectionSchema>;

export const hostStatusSchema = z.object({
  activeId: z.string(),
  connections: z.array(hostConnectionSchema),
  residentSupported: z.boolean(),
  residentInstalled: z.boolean(),
  attachedToResident: z.boolean(),
});
export type HostStatus = z.infer<typeof hostStatusSchema>;

export const hostSwitchStepSchema = z.enum(['probe', 'save', 'stop', 'start', 'open']);
export type HostSwitchStep = z.infer<typeof hostSwitchStepSchema>;

export const hostSwitchJournalSchema = z.object({
  fromId: z.string().min(1),
  toId: z.string().min(1),
  step: hostSwitchStepSchema,
  startedAtMs: z.number().int().nonnegative(),
});
export type HostSwitchJournal = z.infer<typeof hostSwitchJournalSchema>;

export const hostFileSchema = z.object({
  hosts: persistedHostsSchema.default(() => createDefaultPersistedHosts()),
  switch: hostSwitchJournalSchema.optional(),
});
export type HostFile = z.infer<typeof hostFileSchema>;

export const addressRefusalReasonSchema = z.enum(['not_an_address', 'not_https', 'empty_label']);
export type AddressRefusalReason = z.infer<typeof addressRefusalReasonSchema>;

export const hostSwitchFailureReasonSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('invalid_address'), reason: addressRefusalReasonSchema }),
  z.object({ kind: z.literal('unknown_host'), id: z.string() }),
  z.object({
    kind: z.literal('unreachable'),
    origin: z.string(),
    detail: z.string().optional(),
  }),
  z.object({
    kind: z.literal('auth_rejected'),
    origin: z.string(),
    status: z.number().int().optional(),
    detail: z.string().optional(),
  }),
  z.object({
    kind: z.literal('http_error'),
    origin: z.string(),
    status: z.number().int(),
  }),
  z.object({ kind: z.literal('local_start_failed'), detail: z.string().optional() }),
  z.object({ kind: z.literal('open_failed'), origin: z.string(), detail: z.string().optional() }),
  z.object({ kind: z.literal('persistence_failed'), detail: z.string().optional() }),
]);
export type HostSwitchFailureReason = z.infer<typeof hostSwitchFailureReasonSchema>;

export const hostSwitchProgressEventSchema = z.object({
  switching: z.boolean(),
  fromId: z.string(),
  toId: z.string(),
  hostName: z.string(),
  hostOrigin: z.string().nullable(),
  steps: z.array(hostSwitchStepSchema),
  currentIndex: z.number().int().nonnegative(),
  currentStep: hostSwitchStepSchema,
  startedAtMs: z.number().int().nonnegative(),
  stepStartedAtMs: z.number().int().nonnegative(),
  phase: z.enum(['started', 'step', 'completed', 'rolled_back', 'failed']),
  failure: hostSwitchFailureReasonSchema.optional(),
});
export type HostSwitchProgressEvent = z.infer<typeof hostSwitchProgressEventSchema>;

export type BootTarget =
  { kind: 'local' } | { kind: 'remote'; id: string; url: string; origin: string };

export function createDefaultPersistedHosts(): PersistedHosts {
  return {
    activeId: LOCAL_HOST_ID,
    remotes: [],
    deviceTokens: {},
    envDeviceTokens: {},
  };
}

export function normalizeEnvironmentId(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function redactDeviceTokens(input: string): string {
  return input.replace(DEVICE_TOKEN_PATTERN, `${DEVICE_TOKEN_PREFIX}[REDACTED]`);
}

export function validateDeviceToken(
  raw: string,
): { ok: true; token: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(DEVICE_TOKEN_PREFIX) || trimmed.length <= DEVICE_TOKEN_PREFIX.length) {
    return { ok: false, error: 'Invalid paired device token.' };
  }
  return { ok: true, token: trimmed };
}

export function validateRemoteUrl(
  raw: string,
): { ok: true; url: URL; origin: string } | { ok: false; reason: 'not_an_address' | 'not_https' } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, reason: 'not_an_address' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'not_an_address' };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname === '') {
    return { ok: false, reason: 'not_an_address' };
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    return { ok: false, reason: 'not_https' };
  }
  const portSuffix = parsed.port !== '' ? `:${parsed.port}` : '';
  const origin = `${parsed.protocol}//${parsed.hostname}${portSuffix}`;
  return { ok: true, url: parsed, origin };
}

export function normalizeRemoteOrigin(
  raw: string,
): { ok: true; origin: string } | { ok: false; reason: 'not_an_address' | 'not_https' } {
  const res = validateRemoteUrl(raw);
  if (!res.ok) return res;
  return { ok: true, origin: res.origin };
}

export function validateRemoteHostInput(input: {
  url: string;
  label?: string;
}): { ok: true; origin: string; label: string } | { ok: false; reason: AddressRefusalReason } {
  const urlRes = validateRemoteUrl(input.url);
  if (!urlRes.ok) return urlRes;
  if (input.label !== undefined) {
    const trimmedLabel = input.label.trim();
    if (trimmedLabel === '') return { ok: false, reason: 'empty_label' };
    return { ok: true, origin: urlRes.origin, label: trimmedLabel };
  }
  return { ok: true, origin: urlRes.origin, label: urlRes.origin };
}

function slugifyAsciiHost(value: string): string {
  const lower = value.toLowerCase();
  let out = '';
  let lastWasDash = true;
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    const isAsciiAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAsciiAlphaNum) {
      out += lower[i];
      lastWasDash = false;
    } else if (!lastWasDash) {
      out += '-';
      lastWasDash = true;
    }
  }
  return out.endsWith('-') ? out.slice(0, -1) : out;
}

export function slugForRemote(url: string, existing: readonly RemoteHost[]): string {
  let host = 'remote';
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== '') host = parsed.hostname;
  } catch {}
  const base = slugifyAsciiHost(host);
  const prefix = base === '' ? 'remote' : `remote-${base}`;
  let candidate = prefix;
  let n = 2;
  while (candidate === LOCAL_HOST_ID || existing.some((r) => r.id === candidate)) {
    candidate = `${prefix}-${n}`;
    n += 1;
  }
  return candidate;
}

export function switchSteps(toLocal: boolean): HostSwitchStep[] {
  return toLocal ? ['save', 'stop', 'start', 'open'] : ['probe', 'save', 'stop', 'open'];
}

export function bootSteps(toLocal: boolean): HostSwitchStep[] {
  return toLocal ? ['start', 'open'] : ['probe', 'open'];
}

export function sanitizePersistedHosts(hosts: PersistedHosts): {
  hosts: PersistedHosts;
  changed: boolean;
} {
  let changed = false;
  let activeId = hosts.activeId;
  const seenUrls = new Map<string, string>();
  const remotes: RemoteHost[] = [];

  for (const remote of hosts.remotes) {
    const normalized = normalizeRemoteOrigin(remote.url);
    const url = normalized.ok ? normalized.origin : remote.url;
    if (url !== remote.url) changed = true;
    const trimmedName = remote.name.trim();
    const name = trimmedName !== '' ? trimmedName : url;
    if (name !== remote.name) changed = true;
    const existingId = seenUrls.get(url);
    if (existingId !== undefined) {
      if (activeId === remote.id) activeId = existingId;
      changed = true;
      continue;
    }
    seenUrls.set(url, remote.id);
    remotes.push({
      id: remote.id,
      name,
      url,
      ...(remote.environmentId !== undefined ? { environmentId: remote.environmentId } : {}),
      ...(remote.endpoints !== undefined ? { endpoints: remote.endpoints } : {}),
    });
  }

  if (activeId !== LOCAL_HOST_ID && !remotes.some((r) => r.id === activeId)) {
    activeId = LOCAL_HOST_ID;
    changed = true;
  }

  return {
    hosts: {
      activeId,
      remotes,
      deviceTokens: { ...hosts.deviceTokens },
      envDeviceTokens: { ...hosts.envDeviceTokens },
    },
    changed,
  };
}

export function statusFromPersistedHosts(hosts: PersistedHosts): HostStatus {
  const connections: HostConnection[] = [
    { id: LOCAL_HOST_ID, kind: 'local', name: 'Local', url: null },
  ];
  for (const remote of hosts.remotes) {
    const normalized = normalizeRemoteOrigin(remote.url);
    const origin = normalized.ok ? normalized.origin : remote.url;
    connections.push({
      id: remote.id,
      kind: 'remote',
      name: remote.name.trim() !== '' ? remote.name.trim() : origin,
      url: origin,
    });
  }
  return {
    activeId: hosts.activeId,
    connections,
    residentSupported: false,
    residentInstalled: false,
    attachedToResident: false,
  };
}

export function addRemoteHost(
  hosts: PersistedHosts,
  input: { url: string; label?: string },
):
  | { ok: true; hosts: PersistedHosts; host: RemoteHost }
  | { ok: false; reason: AddressRefusalReason } {
  const validated = validateRemoteHostInput(input);
  if (!validated.ok) return validated;
  const remotes = hosts.remotes.map((r) => ({ ...r }));
  const existing = remotes.find((r) => r.url === validated.origin);
  if (existing !== undefined) {
    existing.name = validated.label;
    return {
      ok: true,
      hosts: { ...hosts, remotes },
      host: { ...existing },
    };
  }
  const host: RemoteHost = {
    id: slugForRemote(validated.origin, remotes),
    name: validated.label,
    url: validated.origin,
  };
  remotes.push(host);
  return {
    ok: true,
    hosts: { ...hosts, remotes },
    host: { ...host },
  };
}

export function removeRemoteHost(
  hosts: PersistedHosts,
  id: string,
):
  | {
      ok: true;
      hosts: PersistedHosts;
      wasActive: boolean;
      removedOrigins: string[];
      orphanedEnvIds: string[];
    }
  | { ok: false; error: string } {
  if (id === LOCAL_HOST_ID) {
    return { ok: false, error: 'Cannot remove the local host.' };
  }
  const wasActive = hosts.activeId === id;
  const removedOrigins: string[] = [];
  const removedEnvs: string[] = [];
  const deviceTokens = { ...hosts.deviceTokens };
  const envDeviceTokens = { ...hosts.envDeviceTokens };

  for (const remote of hosts.remotes) {
    if (remote.id !== id) continue;
    const norm = normalizeRemoteOrigin(remote.url);
    if (norm.ok) {
      removedOrigins.push(norm.origin);
      delete deviceTokens[norm.origin];
    }
    if (remote.environmentId !== undefined) {
      removedEnvs.push(remote.environmentId);
    }
  }

  const remotes = hosts.remotes.filter((r) => r.id !== id);
  const orphanedEnvIds: string[] = [];
  for (const envId of removedEnvs) {
    if (!remotes.some((r) => r.environmentId === envId)) {
      orphanedEnvIds.push(envId);
      delete envDeviceTokens[envId];
    }
  }

  return {
    ok: true,
    hosts: {
      activeId: wasActive ? LOCAL_HOST_ID : hosts.activeId,
      remotes,
      deviceTokens,
      envDeviceTokens,
    },
    wasActive,
    removedOrigins,
    orphanedEnvIds,
  };
}

export function resolveBootTarget(hosts: PersistedHosts): BootTarget {
  if (hosts.activeId !== LOCAL_HOST_ID) {
    const remote = hosts.remotes.find((r) => r.id === hosts.activeId);
    if (remote !== undefined) {
      const normalized = normalizeRemoteOrigin(remote.url);
      return {
        kind: 'remote',
        id: remote.id,
        url: remote.url,
        origin: normalized.ok ? normalized.origin : remote.url,
      };
    }
  }
  return { kind: 'local' };
}

export function advanceHostFile(
  file: HostFile,
  input: { fromId: string; toId: string; step: HostSwitchStep; startedAtMs: number },
): HostFile {
  const nextActiveId = input.step === 'probe' ? file.hosts.activeId : input.toId;
  return {
    hosts: {
      ...file.hosts,
      activeId: nextActiveId,
    },
    switch: {
      fromId: input.fromId,
      toId: input.toId,
      step: input.step,
      startedAtMs: input.startedAtMs,
    },
  };
}

export function abandonHostFile(
  file: HostFile,
  fromId: string,
): { file: HostFile; rolledBack: boolean } {
  const rolledBack = file.switch?.step === 'probe' || file.hosts.activeId === fromId;
  const nextActiveId = rolledBack ? fromId : file.hosts.activeId;
  return {
    rolledBack,
    file: {
      hosts: {
        ...file.hosts,
        activeId: nextActiveId,
      },
    },
  };
}

export function completeHostFile(file: HostFile): HostFile {
  return {
    hosts: file.hosts,
  };
}

export function resumeHostFile(file: HostFile): HostFile {
  if (file.switch === undefined) return file;
  const knowsTarget =
    file.switch.toId === LOCAL_HOST_ID ||
    file.hosts.remotes.some((r) => r.id === file.switch?.toId);
  if (!knowsTarget) {
    return { hosts: file.hosts };
  }
  return {
    hosts: {
      ...file.hosts,
      activeId: file.switch.toId,
    },
    switch: file.switch,
  };
}
