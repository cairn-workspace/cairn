import {
  type HostMigrationMoveBody,
  type HostMigrationMoveResult,
  hostMigrationMoveResultSchema,
  isSecureHostOrigin,
  type ParsedPairFragment,
  parsePairFragment,
} from '@cairn/shared';
import { api } from '../api/client.js';
import type { DesktopHostBridge } from '../desktop-shell.js';
import type { TFunc } from '../i18n/translate.js';
import { writeCachedHostStatus } from './desktop-host-cache.js';

export interface ParsedRemoteHost {
  origin: string;
  defaultName: string;
  pairing?: ParsedPairFragment | null;
}

const IPV4_HOST = /^\d+(?:\.\d+){3}$/;

export function parseRemoteHostOrigin(raw: string): ParsedRemoteHost | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname;
  if (host === '') return null;
  const defaultName =
    IPV4_HOST.test(host) || host.includes(':') ? host : host.split('.')[0] || host;
  const pairing = parsePairFragment(parsed.hash);
  return {
    origin: parsed.origin,
    defaultName,
    ...(pairing !== null ? { pairing } : {}),
  };
}

// The one check every place that takes a host address runs before anything restarts: a full address, over https unless
// it is this computer. Returns the line to show, or null when the address can be used.
export function remoteHostAddressError(raw: string, t: TFunc): string | null {
  const parsed = parseRemoteHostOrigin(raw);
  if (parsed === null) return t('请输入以 https:// 开头的完整主机地址。');
  return isSecureHostOrigin(parsed.origin) ? null : t('请使用主机的 https:// 地址。');
}

// Saves a remote host and returns the id the shell gave it, for HostChangeDialog to switch to; null when the shell did
// not save it.
export async function addRemoteHost(
  bridge: DesktopHostBridge,
  input: { url: string; name?: string },
): Promise<string | null> {
  const parsed = parseRemoteHostOrigin(input.url);
  if (parsed === null) throw new Error('Invalid remote host URL');
  const trimmedName = input.name?.trim() ?? '';
  const name = trimmedName === '' ? parsed.defaultName : trimmedName;
  const status = await bridge.addRemote({ name, url: parsed.origin });
  if (status !== null) writeCachedHostStatus(bridge, status);
  const target = status?.connections.find(
    (conn) => conn.kind === 'remote' && conn.url === parsed.origin,
  );
  return target?.id ?? null;
}

// Redeems a pairing link's one-time code through the desktop shell, which has no CORS and saves the device token the
// host issues; returns that token. The code works once, so a caller that needs the token again keeps it.
export function pairRemoteHost(
  bridge: DesktopHostBridge,
  parsed: ParsedRemoteHost & { pairing: ParsedPairFragment },
  deviceName: string,
): Promise<string> {
  return bridge.pairRemote({
    origin: parsed.origin,
    code: parsed.pairing.code,
    environmentId: parsed.pairing.environmentId,
    name: deviceName,
  });
}

// m1: this host moves its data to the new host when that host has none yet, and enrolls this computer's runner there.
// The new host's answer decides: `moved: false` leaves both hosts as they were.
export async function moveDataToHost(input: {
  targetOrigin: string;
  targetAuthToken: string;
  runnerName?: string | undefined;
}): Promise<HostMigrationMoveResult> {
  const body: HostMigrationMoveBody = {
    targetOrigin: input.targetOrigin,
    targetAuthToken: input.targetAuthToken,
    enrollLocalRunner: true,
    ...(input.runnerName !== undefined ? { runnerName: input.runnerName } : {}),
  };
  return hostMigrationMoveResultSchema.parse(
    await api.post<unknown>('/api/server/host-migration/move', body),
  );
}
