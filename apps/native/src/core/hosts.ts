export const LOCAL_ID = 'local';
export const HOST_FILE = 'cairn-host.json';
export const DEVICE_TOKEN_PREFIX = 'cairn_dev_';

export interface RemoteHost {
  id: string;
  name: string;
  url: string;
  environmentId?: string;
}

export interface PersistedHosts {
  activeId: string;
  remotes: RemoteHost[];
  deviceTokens?: Record<string, string>;
  envDeviceTokens?: Record<string, string>;
}

export interface HostFile {
  hosts: PersistedHosts;
  switch?: { fromId: string; toId: string; step: string; startedAtMs: number };
}

export type AddressRefusal = 'empty' | 'invalid' | 'insecure' | 'credentials';

export type HostTarget = { kind: 'local' } | { kind: 'remote'; id: string; url: string };

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

export function validateRemoteUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; refusal: AddressRefusal } {
  const text = raw.trim();
  if (text === '') return { ok: false, refusal: 'empty' };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, refusal: 'invalid' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    return { ok: false, refusal: 'invalid' };
  if (url.username !== '' || url.password !== '') return { ok: false, refusal: 'credentials' };
  if (url.protocol === 'http:' && !isLoopback(url.hostname))
    return { ok: false, refusal: 'insecure' };
  return { ok: true, url };
}

export function originKey(raw: string): string {
  const parsed = validateRemoteUrl(raw);
  if (!parsed.ok) throw new Error(`not a host address: ${raw}`);
  return parsed.url.origin;
}

export function emptyHostFile(): HostFile {
  return { hosts: { activeId: LOCAL_ID, remotes: [] } };
}

export function parseHostFile(text: string | null): HostFile {
  if (text === null) return emptyHostFile();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return emptyHostFile();
  }
  if (typeof raw !== 'object' || raw === null) return emptyHostFile();
  const record = raw as Record<string, unknown>;
  const hostsRaw = (
    typeof record.hosts === 'object' && record.hosts !== null ? record.hosts : {}
  ) as Record<string, unknown>;
  const remotes: RemoteHost[] = [];
  const seenOrigins = new Set<string>();
  const list = Array.isArray(hostsRaw.remotes) ? hostsRaw.remotes : [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      typeof item.url !== 'string'
    )
      continue;
    const parsed = validateRemoteUrl(item.url);
    if (!parsed.ok || seenOrigins.has(parsed.url.origin)) continue;
    seenOrigins.add(parsed.url.origin);
    const remote: RemoteHost = { id: item.id, name: item.name, url: parsed.url.origin };
    if (typeof item.environmentId === 'string' && item.environmentId.trim() !== '') {
      remote.environmentId = item.environmentId.trim();
    }
    remotes.push(remote);
  }
  const hosts: PersistedHosts = {
    activeId: typeof hostsRaw.activeId === 'string' ? hostsRaw.activeId : LOCAL_ID,
    remotes,
  };
  const tokens = stringMap(hostsRaw.deviceTokens);
  const envTokens = stringMap(hostsRaw.envDeviceTokens);
  if (tokens !== undefined) hosts.deviceTokens = tokens;
  if (envTokens !== undefined) hosts.envDeviceTokens = envTokens;
  if (hosts.activeId !== LOCAL_ID && !remotes.some((r) => r.id === hosts.activeId))
    hosts.activeId = LOCAL_ID;
  const file: HostFile = { hosts };
  const sw = record.switch;
  if (typeof sw === 'object' && sw !== null) {
    const j = sw as Record<string, unknown>;
    if (
      typeof j.fromId === 'string' &&
      typeof j.toId === 'string' &&
      typeof j.step === 'string' &&
      typeof j.startedAtMs === 'number'
    ) {
      if (j.toId === LOCAL_ID || remotes.some((r) => r.id === j.toId)) {
        file.switch = { fromId: j.fromId, toId: j.toId, step: j.step, startedAtMs: j.startedAtMs };
      }
    }
  }
  return file;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string') out[k] = v;
  return Object.keys(out).length === 0 ? undefined : out;
}

export function serializeHostFile(file: HostFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

export function resolveTarget(hosts: PersistedHosts): HostTarget {
  if (hosts.activeId !== LOCAL_ID) {
    const remote = hosts.remotes.find((r) => r.id === hosts.activeId);
    if (remote !== undefined) return { kind: 'remote', id: remote.id, url: remote.url };
  }
  return { kind: 'local' };
}

export function deviceTokenFor(
  hosts: PersistedHosts,
  origin: string,
  environmentId?: string,
): string | null {
  const key = originKey(origin);
  const env = environmentId?.trim();
  if (env !== undefined && env !== '') {
    const byEnv = hosts.envDeviceTokens?.[env];
    if (byEnv !== undefined) return byEnv;
    const remote = hosts.remotes.find((r) => originKey(r.url) === key);
    if (remote?.environmentId !== undefined && remote.environmentId !== env) return null;
  }
  return hosts.deviceTokens?.[key] ?? null;
}

function slugFor(url: string, existing: readonly RemoteHost[]): string {
  const host = new URL(url).hostname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefix = host === '' ? 'remote' : `remote-${host}`;
  let candidate = prefix;
  for (let n = 2; candidate === LOCAL_ID || existing.some((r) => r.id === candidate); n += 1)
    candidate = `${prefix}-${n}`;
  return candidate;
}

export function addRemote(
  hosts: PersistedHosts,
  name: string,
  rawUrl: string,
): { hosts: PersistedHosts; id: string } | AddressRefusal {
  const parsed = validateRemoteUrl(rawUrl);
  if (!parsed.ok) return parsed.refusal;
  const origin = parsed.url.origin;
  const known = hosts.remotes.find((r) => originKey(r.url) === origin);
  if (known !== undefined) return { hosts, id: known.id };
  const id = slugFor(origin, hosts.remotes);
  const remote: RemoteHost = {
    id,
    name: name.trim() === '' ? parsed.url.host : name.trim(),
    url: origin,
  };
  return { hosts: { ...hosts, remotes: [...hosts.remotes, remote] }, id };
}

export function removeRemote(hosts: PersistedHosts, id: string): PersistedHosts {
  const gone = hosts.remotes.find((r) => r.id === id);
  if (gone === undefined) return hosts;
  const remotes = hosts.remotes.filter((r) => r.id !== id);
  const next: PersistedHosts = {
    ...hosts,
    remotes,
    activeId: hosts.activeId === id ? LOCAL_ID : hosts.activeId,
  };
  const origin = originKey(gone.url);
  const sibling = remotes.some((r) => originKey(r.url) === origin);
  if (!sibling && hosts.deviceTokens !== undefined) {
    const { [origin]: _dropped, ...rest } = hosts.deviceTokens;
    if (Object.keys(rest).length === 0) delete next.deviceTokens;
    else next.deviceTokens = rest;
  }
  return next;
}

export function switchTo(file: HostFile, id: string, nowMs: number): HostFile {
  const known = id === LOCAL_ID || file.hosts.remotes.some((r) => r.id === id);
  if (!known) return file;
  return {
    hosts: { ...file.hosts, activeId: id },
    switch: { fromId: file.hosts.activeId, toId: id, step: 'save', startedAtMs: nowMs },
  };
}

export function finishSwitch(file: HostFile): HostFile {
  const { switch: _journal, ...rest } = file;
  return rest;
}
