import {
  BROWSER_AUTH_HEADER,
  type HostMigrationMoveBody,
  type HostMigrationMoveResult,
  hostMigrationMoveResultSchema,
  isSecureHostOrigin,
  isWebSocketSignalUrl,
  type ParsedPairFragment,
  parsePairFragment,
} from '@cairn/shared';
import { api } from '../api/client.js';
import type { DesktopHostBridge, DesktopHostStatus } from '../desktop-shell.js';
import type { TFunc } from '../i18n/translate.js';
import { isLoopbackOrigin } from '../lib/pairing-origin.js';

export interface ParsedRemoteHost {
  origin: string;
  defaultName: string;
  pairing?: ParsedPairFragment | null;
}

export type ConnectRemoteHostResult = { mode: 'http'; status: DesktopHostStatus | null };

const DIRECT_PAIR_TIMEOUT_MS = 2_000;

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

export async function addAndSwitchRemoteHost(
  bridge: DesktopHostBridge,
  input: { url: string; name?: string },
): Promise<DesktopHostStatus | null> {
  const parsed = parseRemoteHostOrigin(input.url);
  if (parsed === null) throw new Error('Invalid remote host URL');
  const trimmedName = input.name?.trim() ?? '';
  const name = trimmedName === '' ? parsed.defaultName : trimmedName;
  const status = await bridge.addRemote({ name, url: parsed.origin });
  const target = status?.connections.find(
    (conn) => conn.kind === 'remote' && conn.url === parsed.origin,
  );
  if (target === undefined) return status;
  return bridge.switch(target.id);
}

// Redeems a pairing link's one-time code with the host and returns the device token the host issues for this app.
// The code works once, so a caller that needs the token again keeps it.
export async function pairRemoteHost(
  parsed: ParsedRemoteHost & { pairing: ParsedPairFragment },
  deviceName: string,
): Promise<string> {
  const pairing = parsed.pairing;
  const hasWsSignal = isWebSocketSignalUrl(pairing.signal);
  const samePageOrigin = typeof window !== 'undefined' && window.location?.origin === parsed.origin;
  const skipDirectHttp = hasWsSignal && isLoopbackOrigin(parsed.origin) && !samePageOrigin;

  let pairRes: Response | null = null;
  if (!skipDirectHttp) {
    try {
      pairRes = await fetch(`${parsed.origin}/api/remote/pair`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [BROWSER_AUTH_HEADER]: '1',
        },
        body: JSON.stringify({
          code: pairing.code,
          name: deviceName,
          environmentId: pairing.environmentId,
        }),
        ...(hasWsSignal ? { signal: AbortSignal.timeout(DIRECT_PAIR_TIMEOUT_MS) } : {}),
      });
    } catch (error) {
      if (!hasWsSignal) {
        throw error;
      }
      pairRes = null;
    }
  }

  if (pairRes === null) {
    throw new Error('pairing failed: unreachable');
  }

  if (!pairRes.ok) {
    throw new Error(`pairing failed: ${pairRes.status}`);
  }
  const { token } = (await pairRes.json()) as { token?: unknown };
  if (typeof token !== 'string' || token === '') throw new Error('pairing failed: no token');
  return token;
}

export async function connectRemoteHostWithPairing(
  bridge: DesktopHostBridge,
  input: {
    url: string;
    name?: string;
  },
): Promise<ConnectRemoteHostResult> {
  const parsed = parseRemoteHostOrigin(input.url);
  if (parsed === null) throw new Error('Invalid remote host URL');
  const trimmedName = input.name?.trim() ?? '';
  const deviceName = trimmedName === '' ? parsed.defaultName : trimmedName;
  if (parsed.pairing) await pairRemoteHost({ ...parsed, pairing: parsed.pairing }, deviceName);
  const status = await addAndSwitchRemoteHost(bridge, { url: parsed.origin, name: deviceName });
  return { mode: 'http', status };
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
