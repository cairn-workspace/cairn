import {
  addRemote,
  deviceTokenFor,
  finishSwitch,
  type HostFile,
  LOCAL_ID,
  originKey,
  removeRemote,
  switchTo,
} from '../core/hosts.js';
import type { Copy } from './copy.js';
import { updateHostFile } from './hostStore.js';

export interface HostStatus {
  activeId: string;
  connections: { id: string; kind: 'local' | 'remote'; name: string; url: string | null }[];
  residentSupported: false;
  residentInstalled: false;
  attachedToResident: false;
}

export function statusOf(file: HostFile): HostStatus {
  return {
    activeId: file.hosts.activeId,
    connections: [
      { id: LOCAL_ID, kind: 'local', name: 'Local', url: null },
      ...file.hosts.remotes.map((r) => ({
        id: r.id,
        kind: 'remote' as const,
        name: r.name,
        url: r.url,
      })),
    ],
    residentSupported: false,
    residentInstalled: false,
    attachedToResident: false,
  };
}

export function refusalText(copy: Copy, refusal: string): string {
  switch (refusal) {
    case 'empty':
      return copy.addressEmpty;
    case 'insecure':
      return copy.addressInsecure;
    case 'credentials':
      return copy.addressCredentials;
    default:
      return copy.addressInvalid;
  }
}

export async function addHost(
  name: string,
  url: string,
): Promise<{ ok: true; id: string } | { ok: false; refusal: string }> {
  let refusal: string | null = null;
  let id = '';
  await updateHostFile((file) => {
    const result = addRemote(file.hosts, name, url);
    if (typeof result === 'string') {
      refusal = result;
      return file;
    }
    id = result.id;
    return { ...file, hosts: result.hosts };
  });
  return refusal === null ? { ok: true, id } : { ok: false, refusal };
}

export async function removeHost(id: string): Promise<HostFile> {
  return updateHostFile((file) => ({ ...file, hosts: removeRemote(file.hosts, id) }));
}

export async function switchHost(id: string): Promise<HostFile> {
  await updateHostFile((file) => switchTo(file, id, Date.now()));
  return updateHostFile((file) => finishSwitch(file));
}

export async function saveDeviceToken(
  origin: string,
  token: string,
  environmentId: string | null,
): Promise<void> {
  if (!token.startsWith('cairn_dev_')) throw new Error('not a device token');
  const key = originKey(origin);
  await updateHostFile((file) => {
    const deviceTokens = { ...(file.hosts.deviceTokens ?? {}), [key]: token };
    const env = environmentId?.trim();
    const envDeviceTokens =
      env !== undefined && env !== ''
        ? { ...(file.hosts.envDeviceTokens ?? {}), [env]: token }
        : file.hosts.envDeviceTokens;
    const remotes = file.hosts.remotes.map((r) =>
      originKey(r.url) === key && env !== undefined && env !== ''
        ? { ...r, environmentId: env }
        : r,
    );
    return {
      ...file,
      hosts: {
        ...file.hosts,
        remotes,
        deviceTokens,
        ...(envDeviceTokens === undefined ? {} : { envDeviceTokens }),
      },
    };
  });
}

export async function clearDeviceToken(
  origin: string,
  environmentId: string | null,
): Promise<void> {
  const key = originKey(origin);
  await updateHostFile((file) => {
    const deviceTokens = { ...(file.hosts.deviceTokens ?? {}) };
    delete deviceTokens[key];
    const envDeviceTokens = { ...(file.hosts.envDeviceTokens ?? {}) };
    const env = environmentId?.trim();
    if (env !== undefined && env !== '') delete envDeviceTokens[env];
    const hosts = { ...file.hosts, deviceTokens, envDeviceTokens };
    if (Object.keys(deviceTokens).length === 0)
      delete (hosts as { deviceTokens?: unknown }).deviceTokens;
    if (Object.keys(envDeviceTokens).length === 0)
      delete (hosts as { envDeviceTokens?: unknown }).envDeviceTokens;
    return { ...file, hosts };
  });
}

export function readDeviceToken(
  file: HostFile,
  origin: string,
  environmentId: string | null,
): string | null {
  return deviceTokenFor(file.hosts, origin, environmentId ?? undefined);
}

export async function pairRemote(args: {
  origin: string;
  code: string;
  environmentId: string | null;
  name: string;
}): Promise<string> {
  const origin = originKey(args.origin);
  const res = await fetch(`${origin}/api/remote/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cairn-browser-auth': '1' },
    body: JSON.stringify({ code: args.code, name: args.name, environmentId: args.environmentId }),
  });
  if (res.status === 401) throw new Error('The pairing code is invalid or expired.');
  if (!res.ok) throw new Error(`pairing failed: ${res.status}`);
  const body = (await res.json()) as { token?: unknown; environmentId?: unknown };
  if (typeof body.token !== 'string' || !body.token.startsWith('cairn_dev_'))
    throw new Error('pairing failed: no token');
  const env =
    typeof body.environmentId === 'string' && body.environmentId.trim() !== ''
      ? body.environmentId.trim()
      : args.environmentId;
  await saveDeviceToken(origin, body.token, env);
  return body.token;
}
