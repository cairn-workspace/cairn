import {
  type BrowserActionBody,
  type ComputerControlLease,
  type ComputerScreenKind,
  LAN_DIRECT_PROTOCOL_PREFIX,
  type LanDirectEndpoint,
} from '@cairn/shared';
import { api } from './client.js';

export interface OpenedComputerScreen {
  path: string;
  wsProtocols: string[];
  kind: ComputerScreenKind;
  expiresAt: number;
  generation: number;
  lanDirect?: LanDirectEndpoint;
}

const PREWARM_TTL_MS = 25_000;
const prewarmedScreens = new Map<
  string,
  { expiresAt: number; promise: Promise<OpenedComputerScreen> }
>();
const recentScreenOpens = new Map<string, number>();

function screenCacheKey(teamId: string, computerId: string): string {
  return `${teamId}:${computerId}`;
}

export function prewarmComputerScreen(teamId: string, computerId: string): void {
  const key = screenCacheKey(teamId, computerId);
  const now = Date.now();
  const existing = prewarmedScreens.get(key);
  if (existing !== undefined && existing.expiresAt > now) return;
  const recent = recentScreenOpens.get(key);
  if (recent !== undefined && now - recent < PREWARM_TTL_MS) return;
  const promise = api.post<OpenedComputerScreen>(
    `/api/teams/${teamId}/computers/${computerId}/screen`,
    { kind: 'view' },
  );
  promise.catch(() => {
    if (prewarmedScreens.get(key)?.promise === promise) {
      prewarmedScreens.delete(key);
    }
  });
  prewarmedScreens.set(key, { expiresAt: now + PREWARM_TTL_MS, promise });
}

export function openComputerScreen(
  teamId: string,
  computerId: string,
  body: { kind: ComputerScreenKind; leaseId?: string },
): Promise<OpenedComputerScreen> {
  const key = screenCacheKey(teamId, computerId);
  recentScreenOpens.set(key, Date.now());
  if (body.kind === 'view' && body.leaseId === undefined) {
    const cached = prewarmedScreens.get(key);
    if (cached !== undefined) {
      prewarmedScreens.delete(key);
      if (cached.expiresAt > Date.now()) {
        return cached.promise;
      }
    }
  }
  return api.post<OpenedComputerScreen>(
    `/api/teams/${teamId}/computers/${computerId}/screen`,
    body,
  );
}

export function acquireComputerControl(
  teamId: string,
  computerId: string,
): Promise<ComputerControlLease> {
  return api.post<ComputerControlLease>(`/api/teams/${teamId}/computers/${computerId}/control`, {});
}

export function renewComputerControl(
  teamId: string,
  computerId: string,
  leaseId: string,
): Promise<ComputerControlLease> {
  return api.patch<ComputerControlLease>(`/api/teams/${teamId}/computers/${computerId}/control`, {
    leaseId,
  });
}

export function releaseComputerControl(
  teamId: string,
  computerId: string,
  leaseId: string,
): Promise<{ released: true }> {
  return api.del<{ released: true }>(`/api/teams/${teamId}/computers/${computerId}/control`, {
    leaseId,
  });
}

export function sendBrowserAction(
  teamId: string,
  computerId: string,
  body: BrowserActionBody,
): Promise<{ ok: true }> {
  return api.post<{ ok: true }>(
    `/api/teams/${teamId}/computers/${computerId}/browser-action`,
    body,
  );
}

export function setComputerClipboard(
  teamId: string,
  computerId: string,
  leaseId: string,
  text: string,
): Promise<{ ok: true }> {
  return api.post<{ ok: true }>(`/api/teams/${teamId}/computers/${computerId}/clipboard`, {
    leaseId,
    text,
  });
}

export function getComputerClipboard(
  teamId: string,
  computerId: string,
  leaseId: string,
): Promise<{ text: string }> {
  return api.get<{ text: string }>(
    `/api/teams/${teamId}/computers/${computerId}/clipboard?leaseId=${encodeURIComponent(leaseId)}`,
  );
}

export function computerScreenWsUrl(path: string): string {
  const url = new URL(path, window.location.href);
  url.protocol = url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:';
  return url.toString();
}

function isBrowserTrustedWssHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower || lower === 'localhost' || lower.endsWith('.local')) return false;
  if (lower.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return false;
  return lower.includes('.');
}

export function lanDirectCandidateTargets(
  opened: OpenedComputerScreen,
  pageProtocol: string = window.location.protocol,
): { url: string; wsProtocols: string[] }[] {
  const lan = opened.lanDirect;
  if (lan === undefined || lan.hosts.length === 0) return [];
  if (pageProtocol === 'https:' && lan.protocol !== 'wss') return [];
  const wsProtocols = ['binary', `${LAN_DIRECT_PROTOCOL_PREFIX}${lan.token}`];
  const hosts =
    pageProtocol === 'https:' ? lan.hosts.filter((h) => isBrowserTrustedWssHost(h)) : lan.hosts;
  return hosts.map((host) => {
    const scheme =
      pageProtocol === 'https:'
        ? 'wss'
        : lan.protocol === 'wss' && isBrowserTrustedWssHost(host)
          ? 'wss'
          : 'ws';
    return {
      url: `${scheme}://${host}:${lan.port}${lan.path}`,
      wsProtocols,
    };
  });
}
