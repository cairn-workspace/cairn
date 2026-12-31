import { LocalHost, type LocalHostAddress } from "cairn/native";
import {
  buildDiscoverLanPath,
  type DiscoveredLanHost,
  type DiscoverLanQueryOptions,
  normalizeDiscoveredLanHosts,
} from "../../../../packages/shared/src/tools/mdns";
import { HOME_IN_USE } from "../../../../packages/shared/src/protocol/local-host";
import { t } from "../i18n";
import { isReadyHostConfig, type HostConfig, type SavedHostEntry } from "./types";

export type LocalAwakeMode = "off" | "when_runner_active" | "always";
export type LocalRunnerState = "starting" | "on" | "served" | "off" | "failed";

export interface BootState {
  origin: string | null;
  serverRunning: boolean;
  runnerRunning?: boolean;
  runnerStarting?: boolean;
  runnerDisabledByUser?: boolean;
  lastBootError: { message: string } | null;
  authToken?: string | null;
}

export interface HostAwakeStatus {
  mode: LocalAwakeMode;
  runnerActive: boolean;
  active: boolean;
  keepAwake: string;
}

export interface MacosUnlockStatus {
  supported: boolean;
  enabled: boolean;
  username: string | null;
  defaultUsername: string | null;
}

export interface DesktopPresenceState {
  clientId?: string;
  mainWindowOpen: boolean;
  windowFocused: boolean;
  canNotify: boolean;
  sleeping: boolean;
  locked: boolean;
  systemIdleSec: number;
}

export interface HostLifecycleState {
  hostState: "running" | "parent_exited_draining" | "stopped";
  inFlightCount: number;
  restartPendingOnIdle: boolean;
}

export interface HostTrayState {
  runner: LocalRunnerState;
  keepAwake: string;
  lidClosedAvailable: boolean;
  activeHostId: string;
  activeOrigin: string | null;
  machineId: string | null;
}

export const canUseThisComputer = (): boolean => LocalHost.available();

export const savedThisComputer: SavedHostEntry = {
  id: "this-computer",
  get name() {
    return t("thisComputer.name");
  },
  url: null,
  token: "this-computer",
  source: "this-computer",
};

function startError(message: string | undefined): Error {
  if (message === HOME_IN_USE) return new Error(t("thisComputer.homeInUse"));
  return new Error(message ? t("thisComputer.startFailedWithMsg", { message }) : t("thisComputer.startFailed"));
}

async function askLocalHost<T>(
  address: LocalHostAddress,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${address.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${address.token}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(() => {
    throw startError(undefined);
  });
  const answer = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !answer) throw startError(answer?.error);
  return answer;
}

function launch(): Promise<LocalHostAddress> {
  return LocalHost.start().catch((err: unknown) => {
    throw startError(err instanceof Error ? err.message : undefined);
  });
}

async function requestBridge<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
  return askLocalHost<T>(await launch(), method, path, body);
}

let bootStateListener: ((boot: BootState) => void) | null = null;

export function setBootStateListener(listener: ((boot: BootState) => void) | null): void {
  bootStateListener = listener;
}

function stripBootAuthToken(boot: BootState): BootState {
  const { authToken: _ignored, ...rest } = boot;
  return rest;
}

export async function fetchHostBootState(): Promise<BootState> {
  const boot = stripBootAuthToken(await requestBridge<BootState>("GET", "/host/boot"));
  bootStateListener?.(boot);
  return boot;
}

export async function startThisComputer(): Promise<HostConfig> {
  const address = await launch();
  const found = await askLocalHost<BootState>(address, "GET", "/host/boot");
  const boot = found.serverRunning ? found : await askLocalHost<BootState>(address, "POST", "/host/boot/retry");
  const authToken = typeof boot.authToken === "string" && boot.authToken.trim().length > 0 ? boot.authToken.trim() : null;
  const sanitized = stripBootAuthToken(boot);
  bootStateListener?.(sanitized);
  if (!sanitized.serverRunning || !sanitized.origin) throw startError(sanitized.lastBootError?.message);
  const resolved: HostConfig = {
    ...savedThisComputer,
    url: sanitized.origin.trim(),
    ...(authToken !== null ? { token: authToken } : {}),
  };
  if (!isReadyHostConfig(resolved)) throw startError(sanitized.lastBootError?.message);
  return resolved;
}

export async function runTasksHereFor(host: HostConfig): Promise<void> {
  await askLocalHost<BootState>(await launch(), "POST", "/host/remote-runner", { origin: host.url, token: host.token });
}

export const detachThisComputer = (): Promise<void> => {
  const host = LocalHost as typeof LocalHost & { detach?: () => Promise<void> };
  return typeof host.detach === "function" ? host.detach() : Promise.resolve();
};

export const stopThisComputer = (): Promise<void> => LocalHost.stop();

export const fetchHostAwake = (): Promise<HostAwakeStatus> => requestBridge<HostAwakeStatus>("GET", "/host/awake");

export const setHostAwake = (input: { mode?: LocalAwakeMode; enabled?: boolean }): Promise<HostAwakeStatus> =>
  requestBridge<HostAwakeStatus>("POST", "/host/awake", input);

export const fetchMacosUnlockStatus = (): Promise<MacosUnlockStatus> =>
  requestBridge<MacosUnlockStatus>("GET", "/host/macos-unlock");

export const saveMacosUnlock = (input: { username?: string; password: string }): Promise<MacosUnlockStatus> =>
  requestBridge<MacosUnlockStatus>("POST", "/host/macos-unlock", input);

export const clearMacosUnlock = (): Promise<MacosUnlockStatus> =>
  requestBridge<MacosUnlockStatus>("DELETE", "/host/macos-unlock");

export const updateHostPresenceWindow = (patch: Partial<DesktopPresenceState>): Promise<DesktopPresenceState> =>
  requestBridge<DesktopPresenceState>("POST", "/host/presence/window", patch);

export const pushHostPresence = (input: {
  teamId: string;
  origin?: string;
  token?: string;
  activeThreadId?: string | null;
}): Promise<{ ok: boolean; status: number }> => requestBridge<{ ok: boolean; status: number }>("POST", "/host/presence/push", input);

export const fetchHostTrayState = (): Promise<HostTrayState> => requestBridge<HostTrayState>("GET", "/host/tray");

export const fetchHostLifecycleState = (): Promise<HostLifecycleState> =>
  requestBridge<HostLifecycleState>("GET", "/health");

export const setHostRunnerEnabled = (enabled?: boolean): Promise<{ enabled: boolean; tray: HostTrayState }> =>
  requestBridge<{ enabled: boolean; tray: HostTrayState }>("POST", "/host/runner", enabled === undefined ? {} : { enabled });

function parseSseBlock(block: string): { event: string; data: unknown } | null {
  let event = "message";
  const lines: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) lines.push(line.slice(5).trim());
  }
  if (lines.length === 0) return null;
  try {
    return { event, data: JSON.parse(lines.join("\n")) as unknown };
  } catch {
    return null;
  }
}

export async function subscribeHostEvents(
  onEvent: (event: string, data: unknown) => void,
  signal?: AbortSignal,
): Promise<void> {
  const address = await launch();
  const res = await fetch(`${address.url}/host/events`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${address.token}`,
      Accept: "text/event-stream",
    },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let splitAt = buffer.indexOf("\n\n");
      while (splitAt !== -1) {
        const block = buffer.slice(0, splitAt);
        buffer = buffer.slice(splitAt + 2);
        const parsed = parseSseBlock(block);
        if (parsed) onEvent(parsed.event, parsed.data);
        splitAt = buffer.indexOf("\n\n");
      }
    }
  } catch {
  } finally {
    try {
      await reader.cancel();
    } catch {
    }
  }
}

export { buildDiscoverLanPath, normalizeDiscoveredLanHosts };
export type { DiscoveredLanHost, DiscoverLanQueryOptions };

export async function discoverLanHosts(options?: DiscoverLanQueryOptions): Promise<DiscoveredLanHost[]> {
  const res = await requestBridge<{ hosts?: DiscoveredLanHost[] }>("GET", buildDiscoverLanPath(options));
  return normalizeDiscoveredLanHosts(Array.isArray(res.hosts) ? res.hosts : []);
}
